package hghub

// hg.crypto / hg.codec 的实现（HPP 04 §7、§8）。
//
// 上游经常要求 md5 签名、AES 解封面、RSA 加密登录密码。goja 没有 crypto/atob
// 之外的密码学能力，插件又不该各自打包 JS 实现（体积 + 常数时间问题），所以
// 由宿主用 Go 标准库提供。
//
// 字节交换走 Uint8Array：Go 侧统一用 bytesFromJS / newBytesValue 转换，避免
// 插件里 `hg.crypto.digest(...)` 的返回值拿不到 .length。

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/md5"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"fmt"
	"hash"
	"strconv"
	"strings"

	"github.com/dop251/goja"
	"golang.org/x/net/html/charset"
)

// maxRandomBytes 是 randomBytes 的上限（HPP 04 §7）。
const maxRandomBytes = 65536

// installCrypto 挂载 hg.crypto。
func installCrypto(vm *goja.Runtime, target *goja.Object) {
	namespace := vm.NewObject()

	_ = namespace.Set("digest", func(call goja.FunctionCall) goja.Value {
		algorithm := strings.ToLower(call.Argument(0).String())
		data, err := bytesFromJS(vm, call.Argument(1))
		if err != nil {
			panic(vm.NewTypeError(err.Error()))
		}
		hasher, ok := newHasher(algorithm)
		if !ok {
			panic(vm.NewTypeError("不支持的摘要算法：" + algorithm))
		}
		hasher.Write(data)
		return newBytesValue(vm, hasher.Sum(nil))
	})

	_ = namespace.Set("hmac", func(call goja.FunctionCall) goja.Value {
		algorithm := strings.ToLower(call.Argument(0).String())
		key, err := bytesFromJS(vm, call.Argument(1))
		if err != nil {
			panic(vm.NewTypeError(err.Error()))
		}
		data, err := bytesFromJS(vm, call.Argument(2))
		if err != nil {
			panic(vm.NewTypeError(err.Error()))
		}
		var mac hash.Hash
		switch algorithm {
		case "md5":
			mac = hmac.New(md5.New, key)
		case "sha1":
			mac = hmac.New(sha1.New, key)
		case "sha256":
			mac = hmac.New(sha256.New, key)
		case "sha512":
			mac = hmac.New(sha512.New, key)
		default:
			panic(vm.NewTypeError("不支持的摘要算法：" + algorithm))
		}
		mac.Write(data)
		return newBytesValue(vm, mac.Sum(nil))
	})

	_ = namespace.Set("aesEncrypt", func(call goja.FunctionCall) goja.Value {
		out, err := aesRun(vm, call.Argument(0), call.Argument(1), true)
		if err != nil {
			panic(vm.NewTypeError(err.Error()))
		}
		return newBytesValue(vm, out)
	})

	_ = namespace.Set("aesDecrypt", func(call goja.FunctionCall) goja.Value {
		out, err := aesRun(vm, call.Argument(0), call.Argument(1), false)
		if err != nil {
			panic(vm.NewTypeError(err.Error()))
		}
		return newBytesValue(vm, out)
	})

	_ = namespace.Set("rsaEncrypt", func(call goja.FunctionCall) goja.Value {
		params, err := objectToMap(vm, call.Argument(0))
		if err != nil {
			panic(vm.NewTypeError(err.Error()))
		}
		data, err := bytesFromJS(vm, call.Argument(1))
		if err != nil {
			panic(vm.NewTypeError(err.Error()))
		}
		out, err := rsaEncrypt(params, data)
		if err != nil {
			panic(vm.NewTypeError(err.Error()))
		}
		return newBytesValue(vm, out)
	})

	_ = namespace.Set("randomBytes", func(call goja.FunctionCall) goja.Value {
		length := int(call.Argument(0).ToInteger())
		if length <= 0 || length > maxRandomBytes {
			panic(vm.NewTypeError("randomBytes 长度必须在 1..65536 之间"))
		}
		buf := make([]byte, length)
		if _, err := rand.Read(buf); err != nil {
			panic(vm.NewTypeError("随机源不可用"))
		}
		return newBytesValue(vm, buf)
	})

	_ = namespace.Set("randomUUID", func(goja.FunctionCall) goja.Value {
		buf := make([]byte, 16)
		if _, err := rand.Read(buf); err != nil {
			panic(vm.NewTypeError("随机源不可用"))
		}
		// RFC 4122 v4
		buf[6] = (buf[6] & 0x0f) | 0x40
		buf[8] = (buf[8] & 0x3f) | 0x80
		return vm.ToValue(fmt.Sprintf("%x-%x-%x-%x-%x", buf[0:4], buf[4:6], buf[6:8], buf[8:10], buf[10:16]))
	})

	_ = target.Set("crypto", namespace)
}

// installCodec 挂载 hg.codec。
func installCodec(vm *goja.Runtime, target *goja.Object) {
	namespace := vm.NewObject()

	_ = namespace.Set("base64Encode", func(call goja.FunctionCall) goja.Value {
		data, err := bytesFromJS(vm, call.Argument(0))
		if err != nil {
			panic(vm.NewTypeError(err.Error()))
		}
		options, _ := objectToMap(vm, call.Argument(1))
		urlSafe, _ := options["urlSafe"].(bool)
		pad := true
		if value, ok := options["pad"]; ok {
			if flag, isBool := value.(bool); isBool {
				pad = flag
			}
		}
		encoding := base64.StdEncoding
		if urlSafe {
			encoding = base64.URLEncoding
		}
		if !pad {
			encoding = encoding.WithPadding(base64.NoPadding)
		}
		return vm.ToValue(encoding.EncodeToString(data))
	})

	_ = namespace.Set("base64Decode", func(call goja.FunctionCall) goja.Value {
		out, err := base64Decode(call.Argument(0).String())
		if err != nil {
			panic(vm.NewTypeError("base64 解码失败：" + err.Error()))
		}
		return newBytesValue(vm, out)
	})

	_ = namespace.Set("hexEncode", func(call goja.FunctionCall) goja.Value {
		data, err := bytesFromJS(vm, call.Argument(0))
		if err != nil {
			panic(vm.NewTypeError(err.Error()))
		}
		return vm.ToValue(hex.EncodeToString(data))
	})

	_ = namespace.Set("hexDecode", func(call goja.FunctionCall) goja.Value {
		out, err := hex.DecodeString(strings.TrimSpace(call.Argument(0).String()))
		if err != nil {
			panic(vm.NewTypeError("hex 解码失败：" + err.Error()))
		}
		return newBytesValue(vm, out)
	})

	_ = namespace.Set("utf8Encode", func(call goja.FunctionCall) goja.Value {
		return newBytesValue(vm, []byte(call.Argument(0).String()))
	})

	_ = namespace.Set("utf8Decode", func(call goja.FunctionCall) goja.Value {
		data, err := bytesFromJS(vm, call.Argument(0))
		if err != nil {
			panic(vm.NewTypeError(err.Error()))
		}
		return vm.ToValue(string(data))
	})

	_ = namespace.Set("decodeText", func(call goja.FunctionCall) goja.Value {
		data, err := bytesFromJS(vm, call.Argument(0))
		if err != nil {
			panic(vm.NewTypeError(err.Error()))
		}
		label := call.Argument(1).String()
		encoding, _ := charset.Lookup(label)
		if encoding == nil {
			panic(vm.NewTypeError("不支持的字符集：" + label))
		}
		decoded, decodeErr := encoding.NewDecoder().Bytes(data)
		if decodeErr != nil {
			panic(vm.NewTypeError("字符集解码失败：" + decodeErr.Error()))
		}
		return vm.ToValue(string(decoded))
	})

	_ = target.Set("codec", namespace)
}

// newHasher 按名字构造摘要器。
func newHasher(algorithm string) (hash.Hash, bool) {
	switch algorithm {
	case "md5":
		return md5.New(), true
	case "sha1":
		return sha1.New(), true
	case "sha256":
		return sha256.New(), true
	case "sha512":
		return sha512.New(), true
	default:
		return nil, false
	}
}

// aesRun 执行一次 AES 加解密。
func aesRun(vm *goja.Runtime, paramsValue, dataValue goja.Value, encrypt bool) ([]byte, error) {
	params, err := objectToMap(vm, paramsValue)
	if err != nil {
		return nil, err
	}
	data, err := bytesFromJS(vm, dataValue)
	if err != nil {
		return nil, err
	}
	key, err := bytesFromJS(vm, toValue(vm, params["key"]))
	if err != nil {
		return nil, fmt.Errorf("AES key 不合法：%w", err)
	}
	iv, err := bytesFromJS(vm, toValue(vm, params["iv"]))
	if err != nil {
		return nil, fmt.Errorf("AES iv 不合法：%w", err)
	}
	mode := strings.ToLower(stringValue(params["mode"]))
	padding := strings.ToLower(stringValue(params["padding"]))
	if padding == "" {
		padding = "pkcs7"
	}

	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("AES key 长度不合法：%w", err)
	}

	switch mode {
	case "ecb":
		if encrypt {
			data = pkcs7Pad(data, block.BlockSize(), padding)
			if len(data)%block.BlockSize() != 0 {
				return nil, fmt.Errorf("ECB 输入的字节数必须是块大小的整数倍")
			}
		}
		out := make([]byte, len(data))
		size := block.BlockSize()
		for offset := 0; offset+size <= len(data); offset += size {
			if encrypt {
				block.Encrypt(out[offset:offset+size], data[offset:offset+size])
			} else {
				block.Decrypt(out[offset:offset+size], data[offset:offset+size])
			}
		}
		if !encrypt {
			return pkcs7Unpad(out, padding)
		}
		return out, nil
	case "cbc":
		if len(iv) != block.BlockSize() {
			return nil, fmt.Errorf("CBC 需要 %d 字节的 iv", block.BlockSize())
		}
		if encrypt {
			data = pkcs7Pad(data, block.BlockSize(), padding)
			out := make([]byte, len(data))
			cipher.NewCBCEncrypter(block, iv).CryptBlocks(out, data)
			return out, nil
		}
		if len(data)%block.BlockSize() != 0 {
			return nil, fmt.Errorf("CBC 密文长度必须是块大小的整数倍")
		}
		out := make([]byte, len(data))
		cipher.NewCBCDecrypter(block, iv).CryptBlocks(out, data)
		return pkcs7Unpad(out, padding)
	case "ctr":
		if len(iv) != block.BlockSize() {
			return nil, fmt.Errorf("CTR 需要 %d 字节的 iv", block.BlockSize())
		}
		out := make([]byte, len(data))
		cipher.NewCTR(block, iv).XORKeyStream(out, data)
		return out, nil
	case "gcm":
		aead, gcmErr := cipher.NewGCM(block)
		if gcmErr != nil {
			return nil, gcmErr
		}
		if encrypt {
			return aead.Seal(nil, iv, data, bytesFromJSNoErr(vm, params["aad"])), nil
		}
		out, openErr := aead.Open(nil, iv, data, bytesFromJSNoErr(vm, params["aad"]))
		if openErr != nil {
			return nil, fmt.Errorf("GCM 校验失败")
		}
		return out, nil
	default:
		return nil, fmt.Errorf("不支持的 AES 模式：%s", mode)
	}
}

// rsaEncrypt 用公钥加密（部分上游要求前端 RSA 加密密码）。
func rsaEncrypt(params map[string]any, data []byte) ([]byte, error) {
	publicKey := strings.TrimSpace(stringValue(params["publicKey"]))
	if publicKey == "" {
		return nil, fmt.Errorf("缺少 publicKey")
	}
	block, _ := pem.Decode([]byte(publicKey))
	if block == nil {
		return nil, fmt.Errorf("publicKey 不是合法 PEM")
	}
	var key *rsa.PublicKey
	if parsed, err := x509.ParsePKIXPublicKey(block.Bytes); err == nil {
		if typed, ok := parsed.(*rsa.PublicKey); ok {
			key = typed
		}
	}
	if key == nil {
		if parsed, err := x509.ParsePKCS1PublicKey(block.Bytes); err == nil {
			key = parsed
		}
	}
	if key == nil {
		return nil, fmt.Errorf("publicKey 不是 RSA 公钥")
	}

	switch strings.ToLower(stringValue(params["padding"])) {
	case "", "pkcs1":
		return rsa.EncryptPKCS1v15(rand.Reader, key, data)
	case "oaep-sha1":
		return rsa.EncryptOAEP(sha1.New(), rand.Reader, key, data, nil)
	case "oaep-sha256":
		return rsa.EncryptOAEP(sha256.New(), rand.Reader, key, data, nil)
	default:
		return nil, fmt.Errorf("不支持的 RSA 填充方式")
	}
}

// pkcs7Pad 按需补位；padding 为 none 时原样返回。
func pkcs7Pad(data []byte, blockSize int, padding string) []byte {
	if padding == "none" {
		return data
	}
	remain := len(data) % blockSize
	paddingLen := blockSize - remain
	out := make([]byte, len(data)+paddingLen)
	copy(out, data)
	for index := len(data); index < len(out); index++ {
		out[index] = byte(paddingLen)
	}
	return out
}

// pkcs7Unpad 去掉补位；padding 为 none 时原样返回。
func pkcs7Unpad(data []byte, padding string) ([]byte, error) {
	if padding == "none" {
		return data, nil
	}
	if len(data) == 0 {
		return nil, fmt.Errorf("密文为空")
	}
	length := int(data[len(data)-1])
	if length == 0 || length > len(data) {
		return nil, fmt.Errorf("补位不合法")
	}
	return data[:len(data)-length], nil
}

// base64Decode 同时接受标准与 URL 安全字母表，允许缺省补位。
func base64Decode(text string) ([]byte, error) {
	trimmed := strings.TrimSpace(text)
	trimmed = strings.ReplaceAll(trimmed, "\n", "")
	trimmed = strings.ReplaceAll(trimmed, "\r", "")
	for _, encoding := range []*base64.Encoding{
		base64.StdEncoding,
		base64.RawStdEncoding,
		base64.URLEncoding,
		base64.RawURLEncoding,
	} {
		if out, err := encoding.DecodeString(trimmed); err == nil {
			return out, nil
		}
	}
	return nil, fmt.Errorf("不是合法的 base64")
}

// bytesFromJS 把 JS 值转成 []byte。
//
// 兼容三种常见来源：Uint8Array（Export 可能给 []byte 也可能给数组）、
// 普通数组（[1,2,3]）与字符串（按 UTF-8）。
func bytesFromJS(vm *goja.Runtime, value goja.Value) ([]byte, error) {
	if value == nil || goja.IsUndefined(value) || goja.IsNull(value) {
		return nil, nil
	}
	switch typed := value.Export().(type) {
	case []byte:
		return typed, nil
	case string:
		return []byte(typed), nil
	}
	object := value.ToObject(vm)
	lengthValue := object.Get("length")
	if lengthValue == nil || goja.IsUndefined(lengthValue) || goja.IsNull(lengthValue) {
		return nil, fmt.Errorf("需要字节数组（Uint8Array 或 number[]）")
	}
	length := int(lengthValue.ToInteger())
	if length < 0 || length > maxMaxBytes {
		return nil, fmt.Errorf("字节数组长度不合法")
	}
	out := make([]byte, length)
	for index := 0; index < length; index++ {
		out[index] = byte(object.Get(strconv.Itoa(index)).ToInteger())
	}
	return out, nil
}

// bytesFromJSNoErr 是 bytesFromJS 的宽松版（aad 这类可选参数）。
func bytesFromJSNoErr(vm *goja.Runtime, value any) []byte {
	out, _ := bytesFromJS(vm, toValue(vm, value))
	return out
}

// newBytesValue 把 []byte 包成 JS 的 Uint8Array。
func newBytesValue(vm *goja.Runtime, data []byte) goja.Value {
	values := make([]any, len(data))
	for index, item := range data {
		values[index] = int64(item)
	}
	ctor, ok := goja.AssertConstructor(vm.Get("Uint8Array"))
	if !ok {
		return vm.ToValue(values)
	}
	object, err := ctor(nil, vm.ToValue(values))
	if err != nil {
		return vm.ToValue(values)
	}
	return object
}

// objectToMap 把 JS 对象转成 Go map；非对象返回空表。
func objectToMap(vm *goja.Runtime, value goja.Value) (map[string]any, error) {
	if value == nil || goja.IsUndefined(value) || goja.IsNull(value) {
		return map[string]any{}, nil
	}
	exported := value.Export()
	if mapped, ok := exported.(map[string]any); ok {
		return mapped, nil
	}
	return map[string]any{}, nil
}

// toValue 把 Go 值包回 goja 值。
func toValue(vm *goja.Runtime, value any) goja.Value {
	if value == nil {
		return goja.Null()
	}
	return vm.ToValue(value)
}

// stringValue 取 map 里的字符串字段。
func stringValue(value any) string {
	if text, ok := value.(string); ok {
		return text
	}
	return ""
}
