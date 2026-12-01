package ncm

import (
	"context"
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/dhowden/tag"
)

// 云盘上传的固定值
//
// bucket 是网易云私有云盘的存储桶名，不是用户可见的「我的云盘」；
// bitrate 只是上报字段，不影响转码结果，999000 是客户端约定值
const (
	cloudBucket      = "jd-musicrep-privatecloud-audio-public"
	cloudBitrate     = "999000"
	cloudMaxFileSize = 512 << 20
	cloudMaxWait     = 10 * time.Minute
)

// lbsEndpoint 是上传节点查询地址，变量形式便于单测指向本地桩
var lbsEndpoint = "https://wanproxy.127.net/lbs"

// upload 把浏览器上传的音频存进网易云音乐云盘（/cloud）
//
// 五步链路，缺一步都不行：
//
//  1. /api/cloud/upload/check     用 md5 判重，返回 needUpload 与 songId
//  2. /api/nos/token/alloc        拿 resourceId，回填云盘信息要用
//  3. /api/nos/token/alloc + NOS  真正传文件，仅在 needUpload 时
//  4. /api/upload/cloud/info/v2   写歌曲名、歌手、专辑
//  5. /api/cloud/pub/v2           发布到云盘
//
// 文件先落临时文件：md5、ID3 元数据与上传三处都要读同一份字节，
// multipart part 只能顺序读一次
func (a *api) upload(ctx context.Context, cookie, contentType string, body io.Reader) (*Result, error) {
	file, err := receiveCloudFile(contentType, body)
	if err != nil {
		return nil, &apiError{Status: http.StatusBadRequest, Code: 400, Message: err.Error()}
	}
	defer file.remove()

	ctx, cancel := context.WithTimeout(ctx, cloudMaxWait)
	defer cancel()

	var cookies []string
	collect := func(set []string) { cookies = append(cookies, set...) }

	check, checkCookies, err := a.callJSON(ctx, "/api/cloud/upload/check", cryptoEapi, map[string]any{
		"bitrate": cloudBitrate,
		"ext":     "",
		"length":  file.size,
		"md5":     file.md5,
		"songId":  "0",
		"version": 1,
	}, cookie)
	collect(checkCookies)
	if err != nil {
		return nil, &apiError{Status: http.StatusBadGateway, Code: 502, Message: "云盘判重失败"}
	}
	if code := numberField(check, "code", 0); code != 200 {
		return nil, &apiError{Status: http.StatusUnauthorized, Code: code, Message: upstreamMsg(check, "网易云未登录或上传校验失败")}
	}
	songID := textField(check, "songId")

	// resourceId 用 bucket 留空的 alloc，真正的上传凭证用带 bucket 的 alloc 再取一次
	alloc, allocCookies, err := a.callJSON(ctx, "/api/nos/token/alloc", cryptoEapi, map[string]any{
		"bucket":      "",
		"ext":         fileExtension(file.name),
		"filename":    sanitizeFilename(file.name),
		"local":       false,
		"nos_product": 3,
		"type":        "audio",
		"md5":         file.md5,
	}, cookie)
	collect(allocCookies)
	if err != nil {
		return nil, &apiError{Status: http.StatusBadGateway, Code: 502, Message: "获取上传凭证失败"}
	}
	resourceID := nestedString(alloc, "result", "resourceId")
	if resourceID == "" {
		return nil, &apiError{Status: http.StatusBadGateway, Code: 502, Message: "获取上传凭证失败"}
	}

	if needUpload, _ := check["needUpload"].(bool); needUpload {
		extra, err := a.uploadToNOS(ctx, file, cookie)
		collect(extra)
		if err != nil {
			return nil, &apiError{Status: http.StatusBadGateway, Code: 502, Message: "文件上传失败: " + err.Error()}
		}
	}

	title, artist, album := readAudioTags(file.path)
	if title == "" {
		title = sanitizeFilename(file.name)
	}
	if artist == "" {
		artist = "未知艺术家"
	}
	if album == "" {
		album = "未知专辑"
	}

	info, infoCookies, err := a.callJSON(ctx, "/api/upload/cloud/info/v2", cryptoEapi, map[string]any{
		"md5":        file.md5,
		"songid":     songID,
		"filename":   file.name,
		"song":       title,
		"album":      album,
		"artist":     artist,
		"bitrate":    cloudBitrate,
		"resourceId": resourceID,
	}, cookie)
	collect(infoCookies)
	if err != nil {
		return nil, &apiError{Status: http.StatusBadGateway, Code: 502, Message: "写入云盘信息失败"}
	}
	if code := numberField(info, "code", 0); code != 200 {
		return nil, &apiError{Status: http.StatusBadGateway, Code: code, Message: upstreamMsg(info, "写入云盘信息失败")}
	}

	published := songID
	if value := textField(info, "songId"); value != "" {
		published = value
	}
	pub, pubCookies, err := a.callJSON(ctx, "/api/cloud/pub/v2", cryptoEapi, map[string]any{
		"songid": published,
	}, cookie)
	collect(pubCookies)
	if err != nil {
		return nil, &apiError{Status: http.StatusBadGateway, Code: 502, Message: "发布到云盘失败"}
	}

	// 返回 {...check, ...pub}：前端只看 code，songId 等字段以发布结果为准
	merged := make(map[string]any, len(check)+len(pub))
	for key, value := range check {
		merged[key] = value
	}
	for key, value := range pub {
		merged[key] = value
	}
	if _, ok := merged["code"]; !ok {
		merged["code"] = 200
	}
	return &Result{Body: merged, Cookies: cookies}, nil
}

// uploadToNOS 把文件本体传到网易云对象存储，返回中途刷新的 Set-Cookie
//
// objectKey 里的 "/" 先换成 %2F 再拼 URL；用 url.PathEscape 会把 % 二次编码，
// 签名路径对不上
func (a *api) uploadToNOS(ctx context.Context, file *receivedFile, cookie string) ([]string, error) {
	alloc, cookies, err := a.callJSON(ctx, "/api/nos/token/alloc", cryptoWeapi, map[string]any{
		"bucket":      cloudBucket,
		"ext":         fileExtension(file.name),
		"filename":    sanitizeFilename(file.name),
		"local":       false,
		"nos_product": 3,
		"type":        "audio",
		"md5":         file.md5,
	}, cookie)
	if err != nil {
		return cookies, errors.New("获取上传节点失败")
	}
	objectKey := nestedString(alloc, "result", "objectKey")
	token := nestedString(alloc, "result", "token")
	if objectKey == "" || token == "" {
		return cookies, errors.New("获取上传节点失败")
	}

	node, err := a.uploadNode(ctx)
	if err != nil {
		return cookies, err
	}
	target := strings.TrimRight(node, "/") + "/" + cloudBucket + "/" +
		strings.ReplaceAll(objectKey, "/", "%2F") +
		"?offset=0&complete=true&version=1.0"

	body, err := os.Open(file.path)
	if err != nil {
		return cookies, errors.New("读取临时文件失败")
	}
	defer body.Close()

	request, err := http.NewRequestWithContext(ctx, http.MethodPost, target, body)
	if err != nil {
		return cookies, errors.New("构造上传请求失败")
	}
	request.ContentLength = file.size
	request.Header.Set("x-nos-token", token)
	request.Header.Set("Content-MD5", file.md5)
	request.Header.Set("Content-Type", file.mime)

	response, err := a.nos.Do(request)
	if err != nil {
		return cookies, errors.New("上传到存储节点超时或中断")
	}
	defer response.Body.Close()
	detail, _ := io.ReadAll(io.LimitReader(response.Body, 4<<10))
	if response.StatusCode != http.StatusOK {
		return cookies, fmt.Errorf("存储节点返回 %d: %s", response.StatusCode, strings.TrimSpace(string(detail)))
	}
	return cookies, nil
}

// uploadNode 从网易 LBS 接口取一个可用上传节点
func (a *api) uploadNode(ctx context.Context) (string, error) {
	endpoint := lbsEndpoint + "?version=1.0&bucketname=" + url.QueryEscape(cloudBucket)
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return "", errors.New("构造节点查询失败")
	}
	response, err := a.nos.Do(request)
	if err != nil {
		return "", errors.New("查询上传节点失败")
	}
	defer response.Body.Close()
	var parsed struct {
		Upload []string `json:"upload"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&parsed); err != nil || len(parsed.Upload) == 0 {
		return "", errors.New("没有可用的上传节点")
	}
	return parsed.Upload[0], nil
}

// receivedFile 是落盘后的上传文件
type receivedFile struct {
	path string
	name string
	mime string
	size int64
	md5  string
}

// remove 删除临时文件，失败只留下垃圾文件
func (f *receivedFile) remove() { _ = os.Remove(f.path) }

// receiveCloudFile 从 multipart 里取出第一个文件，边写临时文件边算 md5
//
// Go 的 multipart 按原始字节解码文件名，中文名到这里已是 UTF-8，无需额外修补
func receiveCloudFile(contentType string, body io.Reader) (*receivedFile, error) {
	_, parameters, err := mime.ParseMediaType(contentType)
	if err != nil || parameters["boundary"] == "" {
		return nil, errors.New("需要 multipart/form-data 上传请求")
	}
	reader := multipart.NewReader(body, parameters["boundary"])

	var received *receivedFile
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, errors.New("读取上传内容失败")
		}
		if part.FileName() == "" || received != nil {
			_ = part.Close()
			continue
		}
		temp, err := os.CreateTemp("", "zv-ncm-cloud-*")
		if err != nil {
			_ = part.Close()
			return nil, errors.New("无法创建临时文件")
		}
		hasher := md5.New()
		size, copyErr := io.Copy(io.MultiWriter(temp, hasher), io.LimitReader(part, cloudMaxFileSize+1))
		closeErr := temp.Close()
		_ = part.Close()
		if copyErr != nil || closeErr != nil {
			_ = os.Remove(temp.Name())
			return nil, errors.New("读取上传内容失败")
		}
		if size > cloudMaxFileSize {
			_ = os.Remove(temp.Name())
			return nil, fmt.Errorf("文件超过 %d MB 上限", cloudMaxFileSize>>20)
		}
		mimeType := part.Header.Get("Content-Type")
		if mimeType == "" {
			mimeType = "audio/mpeg"
		}
		received = &receivedFile{
			path: temp.Name(),
			name: part.FileName(),
			mime: mimeType,
			size: size,
			md5:  hex.EncodeToString(hasher.Sum(nil)),
		}
	}
	if received == nil {
		return nil, errors.New("缺少 songFile 文件")
	}
	return received, nil
}

// callJSON 调一次上游并把响应解成 map，同时带回 Set-Cookie 供凭证落库
func (a *api) callJSON(
	ctx context.Context,
	path string,
	mode crypto,
	data map[string]any,
	cookie string,
) (map[string]any, []string, error) {
	result, err := a.client.Do(ctx, Call{Path: path, Crypto: mode, Data: data, Cookie: cookie})
	if err != nil {
		return nil, nil, err
	}
	var parsed map[string]any
	if len(result.Body) > 0 {
		if err := json.Unmarshal(result.Body, &parsed); err != nil {
			return nil, result.Cookies, err
		}
	}
	if parsed == nil {
		parsed = map[string]any{}
	}
	return parsed, result.Cookies, nil
}

// readAudioTags 读 ID3/FLAC/MP4 里的标题、歌手、专辑，读不到返回空串
func readAudioTags(path string) (title, artist, album string) {
	file, err := os.Open(path)
	if err != nil {
		return "", "", ""
	}
	defer file.Close()
	meta, err := tag.ReadFrom(file)
	if err != nil {
		return "", "", ""
	}
	return strings.TrimSpace(meta.Title()), strings.TrimSpace(meta.Artist()), strings.TrimSpace(meta.Album())
}

// fileExtension 取小写后缀，取不到时为 mp3
func fileExtension(name string) string {
	index := strings.LastIndexByte(name, '.')
	if index < 0 || index == len(name)-1 {
		return "mp3"
	}
	return strings.ToLower(name[index+1:])
}

// sanitizeFilename 去掉后缀与空白，并把点换成下划线
func sanitizeFilename(name string) string {
	if strings.TrimSpace(name) == "" {
		return "unknown"
	}
	if index := strings.LastIndexByte(name, '.'); index > 0 {
		name = name[:index]
	}
	name = strings.Join(strings.Fields(name), "")
	name = strings.ReplaceAll(name, ".", "_")
	if name == "" {
		return "unknown"
	}
	return name
}

// nestedString 取 map["a"]["b"] 的字符串值
func nestedString(root map[string]any, keys ...string) string {
	current := root
	for index, key := range keys {
		if index == len(keys)-1 {
			return textField(current, key)
		}
		next, ok := current[key].(map[string]any)
		if !ok {
			return ""
		}
		current = next
	}
	return ""
}

// textField 取字符串字段，数字也转成字符串，songId 有时是 number
func textField(root map[string]any, key string) string {
	switch value := root[key].(type) {
	case string:
		return value
	case float64:
		return strings.TrimSuffix(fmt.Sprintf("%.0f", value), ".0")
	case json.Number:
		return value.String()
	default:
		return ""
	}
}

// numberField 取整型字段，缺失时返回默认值
func numberField(root map[string]any, key string, fallback int) int {
	switch value := root[key].(type) {
	case float64:
		return int(value)
	case json.Number:
		if parsed, err := value.Int64(); err == nil {
			return int(parsed)
		}
	}
	return fallback
}

// upstreamMsg 依次取上游 msg、message、error，缺失时用默认值
func upstreamMsg(root map[string]any, fallback string) string {
	for _, key := range []string{"msg", "message", "error"} {
		if value, ok := root[key].(string); ok && value != "" {
			return value
		}
	}
	return fallback
}
