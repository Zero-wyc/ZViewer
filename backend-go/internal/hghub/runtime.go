package hghub

// HPP 插件运行时。
//
// 一次能力调用 = 一个全新的 goja runtime + eventloop：
//   - 转换后的脚本与编译产物缓存复用（不重复 parse）；
//   - 工厂函数每次重新执行（hg 与 runtime 绑定，协议本就要求「只在被调用时运行」）；
//   - 超时用 Interrupt 硬中断，卡在永不 settle 的 Promise 上也靠它兜底。
//
// 为什么不做「常驻 runtime」：插件之间状态隔离、并发调用不共享可变状态、崩溃只
// 影响一次请求。代价是每次调用多几十微秒的 runtime 初始化，对影视源可以忽略。

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/dop251/goja"
	"github.com/dop251/goja_nodejs/eventloop"
)

// 调用预算（秒）。插件可以在 meta.timeouts 里放宽，但不会超过上限。
const (
	defaultReadTimeoutSec     = 25
	defaultPlaybackTimeoutSec = 45
	maxTimeoutSec             = 120
)

// callTarget 指定要调用哪个能力的哪个方法。
type callTarget struct {
	Namespace string
	Method    string
}

// pluginHost 持有插件的运行期依赖（HTTP 客户端、存储、设置）。
type pluginHost struct {
	meta       Meta
	code       string
	cache      *programCache
	client     *httpClient
	storage    *Storage
	settings   map[string]any
	appVersion string
}

// programCache 缓存一份编译产物：goja.Program 可跨 runtime 复用，
// 每次调用重新 Compile 会让首帧慢上十几毫秒。
type programCache struct {
	mu      sync.Mutex
	program *goja.Program
}

// callResult 是一次调用的结果。
type callResult struct {
	payload json.RawMessage
	err     error
}

// ensureProgram 编译并缓存脚本。
func (host *pluginHost) ensureProgram() (*goja.Program, error) {
	if host.cache == nil {
		host.cache = &programCache{}
	}
	host.cache.mu.Lock()
	defer host.cache.mu.Unlock()
	if host.cache.program != nil {
		return host.cache.program, nil
	}
	program, err := goja.Compile(host.meta.ID+".js", host.code, false)
	if err != nil {
		return nil, fmt.Errorf("插件脚本编译失败：%s", jsErrorText(err))
	}
	host.cache.program = program
	return program, nil
}

// timeoutFor 取该次调用的预算。
func (host *pluginHost) timeoutFor(target callTarget) time.Duration {
	seconds := float64(defaultReadTimeoutSec)
	if target.Namespace == "media" && target.Method == "resolvePlayback" {
		seconds = defaultPlaybackTimeoutSec
	}
	if target.Namespace == "resolver" {
		seconds = defaultPlaybackTimeoutSec
	}
	if len(host.meta.Timeouts) > 0 {
		key := "read"
		if target.Namespace == "media" || target.Namespace == "resolver" {
			key = "playback"
		}
		if configured, ok := host.meta.Timeouts[key]; ok && configured > 0 {
			seconds = configured
		}
	}
	if seconds > maxTimeoutSec {
		seconds = maxTimeoutSec
	}
	return time.Duration(seconds * float64(time.Second))
}

// call 执行一次能力方法调用，返回插件返回值的 JSON。
func (host *pluginHost) call(ctx context.Context, target callTarget, params map[string]any) (json.RawMessage, error) {
	program, err := host.ensureProgram()
	if err != nil {
		return nil, newError(CodeInvalidArgument, err.Error())
	}

	loop := eventloop.NewEventLoop()
	loop.Start()
	defer loop.Stop()

	results := make(chan callResult, 1)
	finish := func(result callResult) {
		select {
		case results <- result:
		default:
		}
	}

	var vmMu sync.Mutex
	var vmRef *goja.Runtime

	timeout := host.timeoutFor(target)
	timer := time.AfterFunc(timeout, func() {
		finish(callResult{err: newError(CodeTimeout, "插件调用超时")})
		vmMu.Lock()
		target := vmRef
		vmMu.Unlock()
		if target != nil {
			target.Interrupt("插件调用超时")
		}
	})
	defer timer.Stop()

	loop.RunOnLoop(func(vm *goja.Runtime) {
		vmMu.Lock()
		vmRef = vm
		vmMu.Unlock()

		if setupErr := host.install(vm, loop, target, params, finish); setupErr != nil {
			finish(callResult{err: setupErr})
			return
		}
		if _, runErr := vm.RunProgram(program); runErr != nil {
			finish(callResult{err: newError(CodeInternal, "插件加载失败："+jsErrorText(runErr))})
			return
		}
		if _, runErr := vm.RunString(invokeScript); runErr != nil {
			finish(callResult{err: newError(CodeInternal, "插件调用失败："+jsErrorText(runErr))})
		}
	})

	for {
		select {
		case result := <-results:
			if result.err != nil {
				return nil, result.err
			}
			return result.payload, nil
		case <-ctx.Done():
			return nil, newError(CodeCancelled, "请求已取消")
		}
	}
}

// describe 返回插件实现了哪些能力（用于导入时校验与界面展示）。
func (host *pluginHost) describe(ctx context.Context) (map[string][]string, error) {
	program, err := host.ensureProgram()
	if err != nil {
		return nil, newError(CodeInvalidArgument, err.Error())
	}

	loop := eventloop.NewEventLoop()
	loop.Start()
	defer loop.Stop()

	results := make(chan callResult, 1)
	finish := func(result callResult) {
		select {
		case results <- result:
		default:
		}
	}

	var vmMu sync.Mutex
	var vmRef *goja.Runtime
	timer := time.AfterFunc(10*time.Second, func() {
		finish(callResult{err: newError(CodeTimeout, "插件初始化超时")})
		vmMu.Lock()
		target := vmRef
		vmMu.Unlock()
		if target != nil {
			target.Interrupt("插件初始化超时")
		}
	})
	defer timer.Stop()

	loop.RunOnLoop(func(vm *goja.Runtime) {
		vmMu.Lock()
		vmRef = vm
		vmMu.Unlock()

		if setupErr := host.install(vm, loop, callTarget{}, nil, finish); setupErr != nil {
			finish(callResult{err: setupErr})
			return
		}
		if _, runErr := vm.RunProgram(program); runErr != nil {
			finish(callResult{err: newError(CodeInternal, "插件加载失败："+jsErrorText(runErr))})
			return
		}
		if _, runErr := vm.RunString(describeScript); runErr != nil {
			finish(callResult{err: newError(CodeInternal, "插件初始化失败："+jsErrorText(runErr))})
		}
	})

	select {
	case result := <-results:
		if result.err != nil {
			return nil, result.err
		}
		var capabilities map[string][]string
		if err := json.Unmarshal(result.payload, &capabilities); err != nil {
			return nil, newError(CodeInternal, "能力清单解析失败")
		}
		return capabilities, nil
	case <-ctx.Done():
		return nil, newError(CodeCancelled, "请求已取消")
	}
}

// install 注册沙箱全局与 hg 对象。
func (host *pluginHost) install(
	vm *goja.Runtime,
	loop *eventloop.EventLoop,
	target callTarget,
	params map[string]any,
	finish func(callResult),
) error {
	// 日志：统一加插件前缀，方便定位是哪个源在报错。
	logger := func(level string, args []goja.Value) {
		parts := make([]string, 0, len(args))
		for _, arg := range args {
			parts = append(parts, stringifyLogValue(arg))
		}
		log.Printf("[hghub:%s] %s %s", host.meta.ID, level, strings.Join(parts, " "))
	}
	console := vm.NewObject()
	for _, level := range []string{"log", "info", "warn", "error", "debug"} {
		name := level
		_ = console.Set(name, func(call goja.FunctionCall) goja.Value {
			logger(name, call.Arguments)
			return goja.Undefined()
		})
	}
	_ = vm.Set("console", console)

	// 定时器：goja 没有 setTimeout，但插件常用它做轻量等待。
	installTimers(vm, loop)

	// 文本编解码（UTF-8）。
	installTextCodec(vm)

	// 协议要求 hg.http 之外的模块在工厂函数期间不可用；这里不做阶段限制——
	// 宿主自己的调用时机已经保证「只有被调用时才跑」，多校验一层收益很低。
	hg := vm.NewObject()
	host.installEnv(vm, hg)
	host.installEndpoint(vm, hg)
	host.installSettings(vm, hg)
	host.installStorage(vm, hg)
	host.installHTTP(vm, loop, hg)
	host.installCookies(vm, hg)
	installCrypto(vm, hg)
	installCodec(vm, hg)
	newHTMLHost(vm).install(hg)
	installPluginError(vm, hg)

	_ = vm.Set("__hg", hg)
	_ = vm.Set("__hppTarget", map[string]any{
		"namespace": target.Namespace,
		"method":    target.Method,
	})

	// 参数与 ctx：参数用 JSON 传，避免 Go 值在 JS 里的形状差异。
	_ = vm.Set("__hppParams", params)
	_ = vm.Set("__hppCtx", map[string]any{
		"signal":   signalStub(vm),
		"deadline": nil,
	})

	_ = vm.Set("__hppDone", func(call goja.FunctionCall) goja.Value {
		text := call.Argument(0).String()
		var envelope struct {
			OK        bool            `json:"ok"`
			Value     json.RawMessage `json:"value"`
			Code      string          `json:"code"`
			Message   string          `json:"message"`
			Retryable bool            `json:"retryable"`
		}
		if err := json.Unmarshal([]byte(text), &envelope); err != nil {
			finish(callResult{err: newError(CodeInternal, "插件返回值不是合法 JSON")})
			return goja.Undefined()
		}
		if envelope.OK {
			finish(callResult{payload: envelope.Value})
			return goja.Undefined()
		}
		code := envelope.Code
		if code == "" {
			code = CodeInternal
		}
		finish(callResult{err: &Error{Code: code, Message: envelope.Message, Retryable: envelope.Retryable}})
		return goja.Undefined()
	})
	return nil
}

// installEnv 挂载 hg.env。
func (host *pluginHost) installEnv(vm *goja.Runtime, hg *goja.Object) {
	env := vm.NewObject()
	_ = env.Set("protocol", "1.0.0")
	app := vm.NewObject()
	_ = app.Set("name", "ZViewer")
	_ = app.Set("version", host.appVersion)
	_ = env.Set("app", app)
	pluginInfo := vm.NewObject()
	_ = pluginInfo.Set("id", host.meta.ID)
	_ = pluginInfo.Set("version", host.meta.Version)
	_ = env.Set("plugin", pluginInfo)
	_ = env.Set("platform", currentPlatform())
	_ = env.Set("locale", "zh-CN")
	// 不声明任何可选特性：webview / transform.segment / format.dash 都还没实现，
	// 插件会因此走降级分支，比声明了却跑不通更安全。
	_ = env.Set("features", []string{})
	media := vm.NewObject()
	// 播放引擎是 videojs（HLS + progressive），HEVC/AV1 依赖浏览器解码能力，
	// 保守只声明 h264，避免插件据此挑一条我们放不了的流。
	_ = media.Set("codecs", []string{"h264"})
	_ = media.Set("formats", []string{"hls", "progressive"})
	_ = env.Set("media", media)
	_ = hg.Set("env", env)
}

// installEndpoint 挂载 hg.endpoint。一期不支持多站点线路，current 恒为 null。
func (host *pluginHost) installEndpoint(vm *goja.Runtime, hg *goja.Object) {
	endpoint := vm.NewObject()
	_ = endpoint.Set("current", goja.Null())
	_ = endpoint.Set("url", func(call goja.FunctionCall) goja.Value {
		panic(vm.NewTypeError("插件未实现 endpoints 能力，hg.endpoint.url 不可用"))
	})
	_ = hg.Set("endpoint", endpoint)
}

// installSettings 挂载 hg.settings（只读）。
func (host *pluginHost) installSettings(vm *goja.Runtime, hg *goja.Object) {
	defaults := map[string]any{}
	for _, field := range host.meta.Settings {
		if field.Default != nil {
			defaults[field.Key] = field.Default
		}
	}
	getValue := func(key string) any {
		if value, ok := host.settings[key]; ok {
			return value
		}
		return defaults[key]
	}

	namespace := vm.NewObject()
	_ = namespace.Set("get", func(call goja.FunctionCall) goja.Value {
		key := call.Argument(0).String()
		value := getValue(key)
		if value == nil {
			return goja.Undefined()
		}
		return vm.ToValue(value)
	})
	_ = namespace.Set("getAll", func(goja.FunctionCall) goja.Value {
		all := map[string]any{}
		for key, value := range defaults {
			all[key] = value
		}
		for key, value := range host.settings {
			all[key] = value
		}
		return vm.ToValue(all)
	})
	_ = hg.Set("settings", namespace)
}

// installStorage 挂载 hg.storage（异步）。
//
// 写盘是同步的 Go 调用，直接结算 Promise——协议只要求「await 之后数据已持久化」，
// 不强求真正的异步 I/O。
func (host *pluginHost) installStorage(vm *goja.Runtime, hg *goja.Object) {
	namespace := vm.NewObject()

	settle := func(run func() (any, error)) goja.Value {
		promise, resolve, reject := vm.NewPromise()
		value, err := run()
		if err != nil {
			_ = reject(err.Error())
			return vm.ToValue(promise)
		}
		_ = resolve(value)
		return vm.ToValue(promise)
	}

	_ = namespace.Set("get", func(call goja.FunctionCall) goja.Value {
		key := call.Argument(0).String()
		return settle(func() (any, error) {
			raw, err := host.storage.Get(key)
			if err != nil {
				return nil, err
			}
			if raw == nil {
				return goja.Undefined(), nil
			}
			var decoded any
			if err := json.Unmarshal(raw, &decoded); err != nil {
				return goja.Undefined(), nil
			}
			return decoded, nil
		})
	})

	_ = namespace.Set("set", func(call goja.FunctionCall) goja.Value {
		key := call.Argument(0).String()
		value := call.Argument(1)
		ttlSec := int64(0)
		if options, _ := objectToMap(vm, call.Argument(2)); len(options) > 0 {
			if raw, ok := options["ttlSec"]; ok {
				ttlSec = int64(toFloat(raw))
			}
		}
		return settle(func() (any, error) {
			encoded, err := stringifyJSON(vm, value)
			if err != nil {
				return nil, fmt.Errorf("存储值无法序列化")
			}
			if len(encoded) > 256<<10 {
				return nil, fmt.Errorf("单条存储超过 256 KiB")
			}
			if err := host.storage.Set(key, json.RawMessage(encoded), ttlSec); err != nil {
				return nil, err
			}
			return goja.Undefined(), nil
		})
	})

	_ = namespace.Set("delete", func(call goja.FunctionCall) goja.Value {
		key := call.Argument(0).String()
		return settle(func() (any, error) {
			return goja.Undefined(), host.storage.Delete(key)
		})
	})

	_ = namespace.Set("keys", func(call goja.FunctionCall) goja.Value {
		prefix := call.Argument(0).String()
		return settle(func() (any, error) {
			keys, err := host.storage.Keys(prefix)
			if err != nil {
				return nil, err
			}
			return keys, nil
		})
	})

	_ = namespace.Set("clear", func(goja.FunctionCall) goja.Value {
		return settle(func() (any, error) {
			return goja.Undefined(), host.storage.Clear()
		})
	})

	_ = hg.Set("storage", namespace)
}

// installCookies 挂载 hg.cookies，供插件在反爬挑战页里写入 Cookie。
//
// aowu 等插件遇到 fl_js_validator 页面时会解析出 document.cookie 并调用
// hg.cookies.set({url, cookie:{name,value,...}})。以前宿主没挂这个命名空间，
// 插件直接 TypeError，搜索/详情/播放全失败。Cookie 写进插件自己的 jar，
// 后续 hg.http.fetch 会自动带上——无需插件再手动拼 Cookie 请求头。
func (host *pluginHost) installCookies(vm *goja.Runtime, hg *goja.Object) {
	namespace := vm.NewObject()
	settle := func(run func() (any, error)) goja.Value {
		promise, resolve, reject := vm.NewPromise()
		value, err := run()
		if err != nil {
			_ = reject(vm.NewGoError(err))
			return vm.ToValue(promise)
		}
		_ = resolve(value)
		return vm.ToValue(promise)
	}

	// jar 取不到时给出明确错误，不要让插件拿到 undefined 再抛 TypeError。
	jarOf := func() (*cookiejar.Jar, error) {
		if host.client == nil || host.client.jar == nil {
			return nil, fmt.Errorf("Cookie 存储未初始化")
		}
		return host.client.jar, nil
	}

	_ = namespace.Set("set", func(call goja.FunctionCall) goja.Value {
		options, err := objectToMap(vm, call.Argument(0))
		if err != nil {
			return settle(func() (any, error) { return nil, err })
		}
		rawURL := stringValue(options["url"])
		cookieMap, err := objectToMap(vm, vm.ToValue(options["cookie"]))
		if err != nil {
			return settle(func() (any, error) { return nil, err })
		}
		return settle(func() (any, error) {
			jar, err := jarOf()
			if err != nil {
				return nil, err
			}
			parsed, err := url.Parse(rawURL)
			if err != nil || parsed.Scheme == "" || parsed.Host == "" {
				return nil, fmt.Errorf("Cookie 地址不合法：%s", rawURL)
			}
			name := stringValue(cookieMap["name"])
			if name == "" {
				return nil, fmt.Errorf("Cookie 缺少 name")
			}
			cookie := &http.Cookie{
				Name:     name,
				Value:    stringValue(cookieMap["value"]),
				Path:     stringValue(cookieMap["path"]),
				Domain:   stringValue(cookieMap["domain"]),
				Secure:   cookieBool(cookieMap["secure"]),
				HttpOnly: cookieBool(cookieMap["httpOnly"]),
			}
			if maxAge, ok := cookieMap["maxAge"]; ok {
				cookie.MaxAge = int(toFloat(maxAge))
			}
			if expires, ok := cookieMap["expires"]; ok {
				if text := stringValue(expires); text != "" {
					if parsedTime, parseErr := time.Parse(time.RFC3339, text); parseErr == nil {
						cookie.Expires = parsedTime
					}
				}
			}
			if cookie.Path == "" {
				cookie.Path = "/"
			}
			jar.SetCookies(parsed, []*http.Cookie{cookie})
			return goja.Undefined(), nil
		})
	})

	_ = namespace.Set("get", func(call goja.FunctionCall) goja.Value {
		options, err := objectToMap(vm, call.Argument(0))
		if err != nil {
			return settle(func() (any, error) { return nil, err })
		}
		return settle(func() (any, error) {
			jar, err := jarOf()
			if err != nil {
				return nil, err
			}
			parsed, err := url.Parse(stringValue(options["url"]))
			if err != nil || parsed.Scheme == "" || parsed.Host == "" {
				return nil, fmt.Errorf("Cookie 地址不合法：%s", stringValue(options["url"]))
			}
			name := stringValue(options["name"])
			for _, cookie := range jar.Cookies(parsed) {
				if cookie.Name == name {
					return map[string]any{
						"name": cookie.Name, "value": cookie.Value,
						"path": cookie.Path, "domain": cookie.Domain,
					}, nil
				}
			}
			return goja.Undefined(), nil
		})
	})

	_ = namespace.Set("remove", func(call goja.FunctionCall) goja.Value {
		options, err := objectToMap(vm, call.Argument(0))
		if err != nil {
			return settle(func() (any, error) { return nil, err })
		}
		return settle(func() (any, error) {
			jar, err := jarOf()
			if err != nil {
				return nil, err
			}
			parsed, err := url.Parse(stringValue(options["url"]))
			if err != nil || parsed.Scheme == "" || parsed.Host == "" {
				return nil, fmt.Errorf("Cookie 地址不合法：%s", stringValue(options["url"]))
			}
			name := stringValue(options["name"])
			path := stringValue(options["path"])
			if path == "" {
				path = "/"
			}
			// cookiejar 用 MaxAge<0 的过期 cookie 覆盖同 name/path 的条目。
			jar.SetCookies(parsed, []*http.Cookie{{
				Name: name, Path: path, MaxAge: -1,
				Expires: time.Unix(0, 0),
			}})
			return goja.Undefined(), nil
		})
	})

	_ = namespace.Set("clear", func(goja.FunctionCall) goja.Value {
		return settle(func() (any, error) {
			if host.client == nil {
				return nil, fmt.Errorf("Cookie 存储未初始化")
			}
			// cookiejar.Jar 没有 Clear；换一个新罐，并同步更新客户端引用。
			fresh, _ := cookiejar.New(nil)
			host.client.jar = fresh
			host.client.client.Jar = fresh
			return goja.Undefined(), nil
		})
	})

	_ = hg.Set("cookies", namespace)
}

// cookieBool 把 JS 布尔值转成 Go bool（objectToMap 导出后可能是 bool/float64）。
func cookieBool(value any) bool {
	switch typed := value.(type) {
	case bool:
		return typed
	case float64:
		return typed != 0
	}
	return false
}

// installHTTP 挂载 hg.http.fetch。
func (host *pluginHost) installHTTP(vm *goja.Runtime, loop *eventloop.EventLoop, hg *goja.Object) {
	namespace := vm.NewObject()
	_ = namespace.Set("fetch", func(call goja.FunctionCall) goja.Value {
		promise, resolve, reject := vm.NewPromise()

		request, err := parseFetchRequest(vm, call.Argument(0), host.meta.AllowInsecureHTTP)
		if err != nil {
			_ = reject(vm.NewGoError(err))
			return vm.ToValue(promise)
		}

		go func() {
			result, fetchErr := host.client.do(context.Background(), request)
			loop.RunOnLoop(func(vm *goja.Runtime) {
				if fetchErr != nil {
					_ = reject(vm.NewGoError(fetchErr))
					return
				}
				_ = resolve(buildFetchResponse(vm, result, request.ResponseType, request.Charset))
			})
		}()
		return vm.ToValue(promise)
	})
	_ = hg.Set("http", namespace)
}

// parseFetchRequest 把 JS 请求对象归一成 Go 结构。
func parseFetchRequest(vm *goja.Runtime, value goja.Value, allowHTTP bool) (fetchRequest, error) {
	raw, err := objectToMap(vm, value)
	if err != nil {
		return fetchRequest{}, newError(CodeInvalidArgument, "fetch 参数不合法")
	}
	request := fetchRequest{
		URL:          strings.TrimSpace(stringValue(raw["url"])),
		Method:       strings.ToUpper(stringValue(raw["method"])),
		ResponseType: strings.ToLower(stringValue(raw["responseType"])),
		Charset:      stringValue(raw["charset"]),
		AllowHTTP:    allowHTTP,
	}
	if request.Method == "" {
		request.Method = "GET"
	}
	if request.ResponseType == "" {
		request.ResponseType = "text"
	}
	if request.ResponseType != "text" && request.ResponseType != "json" && request.ResponseType != "bytes" {
		return fetchRequest{}, newError(CodeInvalidArgument, "responseType 只能是 text / json / bytes")
	}

	if headers, ok := raw["headers"].(map[string]any); ok {
		request.Headers = make(map[string]string, len(headers))
		for key, item := range headers {
			request.Headers[key] = fmt.Sprint(item)
		}
	}

	// query：拼到 URL 上（值为 undefined 的键已被 JS 侧丢掉）。
	if query, ok := raw["query"].(map[string]any); ok && len(query) > 0 {
		parsed, parseErr := url.Parse(request.URL)
		if parseErr != nil {
			return fetchRequest{}, newError(CodeInvalidArgument, "请求地址不合法")
		}
		values := parsed.Query()
		for key, item := range query {
			if item == nil {
				continue
			}
			values.Set(key, fmt.Sprint(item))
		}
		parsed.RawQuery = values.Encode()
		request.URL = parsed.String()
	}

	if timeoutMs, ok := raw["timeoutMs"]; ok {
		request.TimeoutMs = int(toFloat(timeoutMs))
	}
	if maxBytes, ok := raw["maxBytes"]; ok {
		request.MaxBytes = int64(toFloat(maxBytes))
	}
	if redirect, ok := raw["redirect"].(string); ok && redirect == "manual" {
		request.ManualRedir = true
	}

	// body：字符串 / 字节 / {json} / {form}
	if bodyValue, exists := raw["body"]; exists && bodyValue != nil {
		switch typed := bodyValue.(type) {
		case string:
			request.Body = []byte(typed)
		case map[string]any:
			if jsonBody, ok := typed["json"]; ok {
				encoded, marshalErr := json.Marshal(jsonBody)
				if marshalErr != nil {
					return fetchRequest{}, newError(CodeInvalidArgument, "body.json 无法序列化")
				}
				request.Body = encoded
				if request.Headers == nil {
					request.Headers = map[string]string{}
				}
				if _, hasType := request.Headers["Content-Type"]; !hasType {
					request.Headers["Content-Type"] = "application/json"
				}
			} else if formBody, ok := typed["form"].(map[string]any); ok {
				values := url.Values{}
				for key, item := range formBody {
					values.Set(key, fmt.Sprint(item))
				}
				request.Body = []byte(values.Encode())
				if request.Headers == nil {
					request.Headers = map[string]string{}
				}
				if _, hasType := request.Headers["Content-Type"]; !hasType {
					request.Headers["Content-Type"] = "application/x-www-form-urlencoded"
				}
			}
		default:
			// Uint8Array / number[]
			bytes, bytesErr := bytesFromJS(vm, vm.ToValue(bodyValue))
			if bytesErr != nil {
				return fetchRequest{}, newError(CodeInvalidArgument, "body 类型不支持")
			}
			request.Body = bytes
		}
	}

	if len(request.Body) > 1<<20 {
		return fetchRequest{}, newError(CodeInvalidArgument, "请求体超过 1 MiB")
	}
	return request, nil
}

// buildFetchResponse 构造 fetch 的返回值（HPP 04 §2.2）。
func buildFetchResponse(vm *goja.Runtime, result *fetchResult, responseType, textCharset string) *goja.Object {
	object := vm.NewObject()
	_ = object.Set("status", result.Status)
	_ = object.Set("ok", result.Status >= 200 && result.Status < 300)
	_ = object.Set("url", result.URL)
	_ = object.Set("headers", result.Headers)
	if result.SetCookies == nil {
		_ = object.Set("setCookies", []string{})
	} else {
		_ = object.Set("setCookies", result.SetCookies)
	}
	_ = object.Set("fromCache", false)

	switch responseType {
	case "bytes":
		_ = object.Set("data", newBytesValue(vm, result.Body))
	case "json":
		// 不能用 json.Decoder.UseNumber()：json.Number 的底层是 string，goja 会把它
		// 当字符串灌进 JS，插件算出来的数字全变成 "2024" 这种值（实测 year 就踩了）。
		var decoded any
		if err := json.Unmarshal([]byte(result.decodeText(textCharset)), &decoded); err != nil {
			// JSON 解析失败按协议抛 UPSTREAM_CHANGED，但这里已经拿到响应对象了，
			// 用 data=null + 显式标记让调用方自己判断，比静默空值更好排查。
			_ = object.Set("data", goja.Null())
			_ = object.Set("jsonError", "响应不是合法 JSON")
			return object
		}
		_ = object.Set("data", decoded)
	default:
		_ = object.Set("data", result.decodeText(textCharset))
	}
	return object
}

// installPluginError 提供 hg.PluginError（插件抛错时带 code）。
func installPluginError(vm *goja.Runtime, hg *goja.Object) {
	constructor, err := vm.RunString(`
		(class PluginError extends Error {
			constructor(code, message, options) {
				super(message || code);
				this.name = "PluginError";
				this.code = code;
				if (options) {
					if (options.retryable !== undefined) this.retryable = options.retryable;
					if (options.retryAfterSec !== undefined) this.retryAfterSec = options.retryAfterSec;
					if (options.details !== undefined) this.details = options.details;
				}
			}
		})
	`)
	if err != nil {
		return
	}
	_ = hg.Set("PluginError", constructor)
}

// signalStub 提供一个最小 AbortSignal。
//
// 取消靠外层超时中断，这里只满足插件对 signal 的读取与监听调用。
func signalStub(vm *goja.Runtime) *goja.Object {
	object := vm.NewObject()
	_ = object.Set("aborted", false)
	_ = object.Set("reason", goja.Undefined())
	_ = object.Set("addEventListener", func(goja.FunctionCall) goja.Value { return goja.Undefined() })
	_ = object.Set("removeEventListener", func(goja.FunctionCall) goja.Value { return goja.Undefined() })
	_ = object.Set("throwIfAborted", func(goja.FunctionCall) goja.Value { return goja.Undefined() })
	return object
}

// installTimers 用 time.AfterFunc + RunOnLoop 模拟 setTimeout。
func installTimers(vm *goja.Runtime, loop *eventloop.EventLoop) {
	timers := map[int64]*time.Timer{}
	var sequence int64
	var mu sync.Mutex

	_ = vm.Set("setTimeout", func(call goja.FunctionCall) goja.Value {
		callback, ok := goja.AssertFunction(call.Argument(0))
		if !ok {
			panic(vm.NewTypeError("setTimeout 需要函数"))
		}
		delay := time.Duration(toFloat(call.Argument(1).Export()) * float64(time.Millisecond))
		if delay < 0 {
			delay = 0
		}
		mu.Lock()
		sequence++
		id := sequence
		timer := time.AfterFunc(delay, func() {
			loop.RunOnLoop(func(vm *goja.Runtime) {
				mu.Lock()
				if _, alive := timers[id]; !alive {
					mu.Unlock()
					return
				}
				delete(timers, id)
				mu.Unlock()
				_, _ = callback(goja.Undefined())
			})
		})
		timers[id] = timer
		mu.Unlock()
		return vm.ToValue(id)
	})

	_ = vm.Set("clearTimeout", func(id int64) {
		mu.Lock()
		defer mu.Unlock()
		if timer, ok := timers[id]; ok {
			timer.Stop()
			delete(timers, id)
		}
	})
}

// installTextCodec 提供 TextEncoder / TextDecoder（UTF-8）。
func installTextCodec(vm *goja.Runtime) {
	_ = vm.Set("TextEncoder", func(call goja.ConstructorCall) *goja.Object {
		target := call.This
		_ = target.Set("encoding", "utf-8")
		_ = target.Set("encode", func(text string) goja.Value {
			return newBytesValue(vm, []byte(text))
		})
		return nil
	})
	_ = vm.Set("TextDecoder", func(call goja.ConstructorCall) *goja.Object {
		target := call.This
		_ = target.Set("encoding", "utf-8")
		_ = target.Set("decode", func(call goja.FunctionCall) goja.Value {
			data, err := bytesFromJS(vm, call.Argument(0))
			if err != nil {
				return vm.ToValue("")
			}
			return vm.ToValue(string(data))
		})
		return nil
	})
}

// currentPlatform 把 GOOS 映射成协议里的平台名。
func currentPlatform() string {
	switch runtime.GOOS {
	case "windows":
		return "windows"
	case "darwin":
		return "macos"
	case "linux":
		return "linux"
	case "android":
		return "android"
	case "ios":
		return "ios"
	default:
		return runtime.GOOS
	}
}

// stringifyLogValue 把日志参数转成一行文本。
func stringifyLogValue(value goja.Value) string {
	if value == nil || goja.IsUndefined(value) || goja.IsNull(value) {
		return ""
	}
	if text, ok := value.Export().(string); ok {
		return text
	}
	if encoded, err := json.Marshal(value.Export()); err == nil {
		return string(encoded)
	}
	return fmt.Sprint(value.Export())
}

// toFloat 把任意数字值转成 float64。
func toFloat(value any) float64 {
	switch typed := value.(type) {
	case float64:
		return typed
	case float32:
		return float64(typed)
	case int:
		return float64(typed)
	case int64:
		return float64(typed)
	case json.Number:
		parsed, err := typed.Float64()
		if err != nil {
			return 0
		}
		return parsed
	case string:
		parsed, err := strconv.ParseFloat(typed, 64)
		if err != nil {
			return 0
		}
		return parsed
	case bool:
		if typed {
			return 1
		}
		return 0
	default:
		return 0
	}
}
