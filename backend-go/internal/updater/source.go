package updater

// 更新源有两种：GitHub 原链路，与大陆镜像产物仓库 Zero-wyc/ZviewerRelease
//
// 镜像仓库根目录放 latest.json 清单与三个平台的包，CI 每次正式发版整体替换后再镜像到 GitCode。
// 清单带版本、文件名、大小、sha256，一次请求即可取值，避开各平台 Release 接口的字段差异
//
// 下载走 GitCode 的仓库文件接口 api.gitcode.com/.../raw/<文件>?ref=main，见 mirrorRawBase
//
// 偏好落在 config/update-source.json 而不是数据库：system_settings 是整行表，
// Go 侧不改表结构，加列会让存量库的 SELECT 启动即失败；config/ 在自动更新时会被备份还原

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

const (
	// SourceGitHub 走 api.github.com，可选 CDN 前缀
	SourceGitHub = "github"
	// SourceGitCode 是大陆镜像源，读 ZviewerRelease 产物仓库
	//
	// 常量值保持 "gitcode"：update-source.json 与 ZVIEWER_UPDATE_SOURCE 里已写死该值，改值会让存量偏好失效
	SourceGitCode = "gitcode"

	// mirrorOwnerRepo 是存放正式版产物的独立仓库，避免主仓库每次发版被二进制撑大
	mirrorOwnerRepo = "Zero-wyc/ZviewerRelease"
	// mirrorRawBase 是 GitCode 的仓库文件直连接口前缀
	//
	// 不用 raw.gitcode.com：该域名前挂 CloudWAF，对非浏览器指纹一律回 418，Go 的 http.Client 直接被挡
	// api.gitcode.com 的 /raw/ 端点返回 octet-stream、支持 Range、不过 WAF
	mirrorRawBase = "https://api.gitcode.com/api/v5/repos/Zero-wyc/ZviewerRelease/raw"
	// mirrorRef 是产物仓库的分支，GitCode 的 raw 端点强制要求显式 ?ref=
	mirrorRef = "main"
	// mirrorManifestName 是 CI 生成的版本清单文件名
	mirrorManifestName = "latest.json"

	// sourceFileName 是更新源偏好的文件名，落在 <root>/config/ 下
	sourceFileName = "update-source.json"
)

// sourcePreference 是配置文件形状，指针用来区分字段缺失，缺失按默认处理
type sourcePreference struct {
	UseGitCode *bool `json:"useGitCode"`
}

// mirrorManifest 是 ZviewerRelease 仓库里 latest.json 的形状（由 CI 生成）
//
// 字段全部可缺省，任何一项缺失都应报一条清楚的错，而不是让反序列化整体失败
type mirrorManifest struct {
	// Tag 形如 v5.1.0，缺失时用 Version 拼
	Tag string `json:"tag"`
	// Version 是不带 v 的版本号（5.1.0），仅在 Tag 缺失时使用
	Version     string        `json:"version"`
	Commit      string        `json:"commit"`
	PublishedAt string        `json:"publishedAt"`
	ReleaseURL  string        `json:"releaseUrl"`
	Notes       string        `json:"notes"`
	Assets      []mirrorAsset `json:"assets"`
}

// mirrorAsset 是清单里的一个产物：名字、大小、摘要，外加可选直链
//
// URL 非空时直接使用，为空则按镜像前缀加文件名拼，换下载通道只改 CI 即可
type mirrorAsset struct {
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
	URL    string `json:"url"`
}

// mirrorFileURL 拼产物仓库里某个文件的直链
//
// 清单和安装包走同一端点，只是文件名不同；?ref= 是接口硬要求，少了会 404
func mirrorFileURL(base, name string) string {
	return base + "/" + url.PathEscape(name) + "?ref=" + mirrorRef
}

// SourcePreferencePath 返回偏好文件路径
func SourcePreferencePath(root string) string {
	return filepath.Join(root, "config", sourceFileName)
}

// ReadSourcePreference 读取偏好，文件缺失或格式不对时按默认（镜像源）处理
//
// 这个开关只影响从哪个站取更新，读失败不该拦死整个检查更新
func ReadSourcePreference(root string) bool {
	raw, err := os.ReadFile(SourcePreferencePath(root))
	if err != nil {
		return true
	}
	var pref sourcePreference
	if err := json.Unmarshal(raw, &pref); err != nil || pref.UseGitCode == nil {
		return true
	}
	return *pref.UseGitCode
}

// WriteSourcePreference 原子写入偏好，先写 .tmp 再 rename，避免半截文件
func WriteSourcePreference(root string, useMirror bool) error {
	path := SourcePreferencePath(root)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(sourcePreference{UseGitCode: &useMirror}, "", "  ")
	if err != nil {
		return err
	}
	temp := path + ".tmp"
	if err := os.WriteFile(temp, append(raw, '\n'), 0o644); err != nil {
		return err
	}
	return os.Rename(temp, path)
}

// updateSource 决议本次使用的更新源
//
// 优先级为 Service.Source（调用方显式指定）> ZVIEWER_UPDATE_SOURCE 环境变量 > 配置文件 > 默认镜像
func (s *Service) updateSource() string {
	if s.Source != "" {
		return s.Source
	}
	switch strings.ToLower(strings.TrimSpace(os.Getenv("ZVIEWER_UPDATE_SOURCE"))) {
	case SourceGitHub:
		return SourceGitHub
	case SourceGitCode, "mirror":
		// mirror 是镜像源的兼容别名
		return SourceGitCode
	}
	if ReadSourcePreference(s.Root) {
		return SourceGitCode
	}
	return SourceGitHub
}

// mirrorBase 返回镜像仓库的 raw 前缀
//
// MirrorBase 只在测试里被改写（httptest 假站），生产恒为 GitCode 前缀
func (s *Service) mirrorBase() string {
	base := strings.TrimSpace(s.MirrorBase)
	if base == "" {
		base = mirrorRawBase
	}
	return strings.TrimRight(base, "/")
}

// fetchGitHubReleases 走 GitHub 原链路
func (s *Service) fetchGitHubReleases(ctx context.Context) ([]githubRelease, error) {
	apiURL := fmt.Sprintf("%s/repos/%s/%s/releases?per_page=10", s.APIBase, repoOwner, repoName)
	var releases []githubRelease
	if err := s.httpGetJSON(ctx, apiURL, &releases); err != nil {
		return nil, err
	}
	return releases, nil
}

// fetchMirrorReleases 读产物仓库的 latest.json，拼成一条已发布版本
//
// 清单里只有最新一个正式版，天然满足 selectRelease 依赖的列表首条最新，
// 也省掉各平台 Release 接口的排序与字段差异
func (s *Service) fetchMirrorReleases(ctx context.Context) ([]githubRelease, error) {
	base := s.mirrorBase()
	var manifest mirrorManifest
	if err := s.httpGetJSON(ctx, mirrorFileURL(base, mirrorManifestName), &manifest); err != nil {
		return nil, err
	}

	tag := strings.TrimSpace(manifest.Tag)
	if tag == "" {
		version := strings.TrimPrefix(strings.TrimSpace(manifest.Version), "v")
		if version == "" {
			return nil, errors.New("版本清单缺少 tag / version 字段")
		}
		tag = "v" + version
	}

	assets := make([]githubAsset, 0, len(manifest.Assets))
	for _, asset := range manifest.Assets {
		name := strings.TrimSpace(asset.Name)
		if name == "" {
			continue
		}
		downloadURL := strings.TrimSpace(asset.URL)
		if downloadURL == "" {
			downloadURL = mirrorFileURL(base, name)
		}
		assets = append(assets, githubAsset{
			Name:               name,
			Size:               asset.Size,
			BrowserDownloadURL: downloadURL,
		})
	}
	if len(assets) == 0 {
		return nil, errors.New("版本清单里没有任何平台产物")
	}

	name := tag
	release := githubRelease{
		TagName:   tag,
		Name:      &name,
		HTMLURL:   manifest.ReleaseURL,
		CreatedAt: manifest.PublishedAt,
		Assets:    assets,
	}
	if manifest.PublishedAt != "" {
		published := manifest.PublishedAt
		release.PublishedAt = &published
	}
	if manifest.Notes != "" {
		notes := manifest.Notes
		release.Body = &notes
	}
	return []githubRelease{release}, nil
}

// fetchReleases 取发布列表，返回实际生效的来源
//
// 镜像源失败或清单为空时直接报错，不回退 GitHub：静默换源会让人以为镜像可用，
// 实际流量却悄悄走了境外
func (s *Service) fetchReleases(ctx context.Context, source string) ([]githubRelease, string, error) {
	if source == SourceGitCode {
		releases, err := s.fetchMirrorReleases(ctx)
		if err != nil {
			return nil, SourceGitCode, fmt.Errorf(
				"镜像更新源不可用：%v（可在更新设置中关闭「使用镜像更新源」改用 GitHub）", err)
		}
		if len(releases) == 0 {
			return nil, SourceGitCode, errors.New(
				"镜像仓库暂无发布版本（可在更新设置中关闭「使用镜像更新源」改用 GitHub）")
		}
		return releases, SourceGitCode, nil
	}
	releases, err := s.fetchGitHubReleases(ctx)
	return releases, SourceGitHub, err
}
