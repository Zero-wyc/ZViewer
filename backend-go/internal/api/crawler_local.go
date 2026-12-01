// 本机爬虫引擎
//
// 站点列表与搜索由后端进程内的 internal/crawler 完成，不再依赖 127.0.0.1:3789 的 Python 进程
// 规则存在 crawler/data/rules，与桌面端「爬虫引擎」管理页共用同一批文件
// 装配细节在 internal/crawler/runtime.go，这里只有进程级单例、目录探测与错误映射
// 找不到爬虫根目录时 localCrawler() 返回 nil，调用方沿用 3789 转发
package api

import (
	"encoding/json"
	"net/http"
	"sync"

	"zviewer/backend/internal/crawler"
	"zviewer/backend/internal/httpx"
)

var (
	crawlerMu       sync.Mutex
	crawlerResolved bool
	crawlerBundle   *crawler.Runtime
)

// localCrawlerBundle 是引擎单例的类型别名，管理接口里的 bundle.Store、bundle.Browser 写法保持不变
type localCrawlerBundle = crawler.Runtime

// crawlerRoot 找爬虫根目录（其下有 data/rules 或 docs），候选顺序见 crawler.ResolveRoot
func crawlerRoot() string {
	return crawler.ResolveRoot()
}

// localBundle 返回进程内的引擎，没有可用规则目录时返回 nil
//
// 单例是刻意的：规则目录、搜索日志、脚本运行时都是进程级资源，重建会丢日志并反复初始化 goja
func localBundle() *localCrawlerBundle {
	crawlerMu.Lock()
	defer crawlerMu.Unlock()
	if crawlerResolved {
		return crawlerBundle
	}
	crawlerResolved = true

	root := crawlerRoot()
	if root == "" {
		return nil
	}
	bundle, err := crawler.Boot(root)
	if err != nil {
		return nil
	}
	crawlerBundle = bundle
	return crawlerBundle
}

// localCrawler 返回进程内的搜索服务，没有可用规则目录时返回 nil
func localCrawler() *crawler.SearchService {
	if bundle := localBundle(); bundle != nil {
		return bundle.Search
	}
	return nil
}

// localPlayResolver 返回进程内的播放解析器，没有可用规则目录时返回 nil
func localPlayResolver() *crawler.PlayResolver {
	if bundle := localBundle(); bundle != nil {
		return bundle.Play
	}
	return nil
}

// localChallengeStore 返回进程内的验证会话表，没有可用规则目录时返回 nil
func localChallengeStore() *crawler.ChallengeStore {
	if bundle := localBundle(); bundle != nil {
		return bundle.Challenges
	}
	return nil
}

// resetLocalCrawler 仅供测试，丢掉单例，下次调用重新探测目录
func resetLocalCrawler() {
	crawlerMu.Lock()
	defer crawlerMu.Unlock()
	crawlerResolved = false
	crawlerBundle = nil
}

// crawlerErrorStatus 把引擎错误码映射成 HTTP 状态
//
// challenge_required 用 409，前端据此弹验证窗；参数与规则类错误 400，上游抓取失败 502，其余 500
func crawlerErrorStatus(code string) int {
	switch code {
	case "challenge_required":
		return 409
	case "site_required", "keyword_required", "site_not_found", "site_forbidden", "rule_error":
		return 400
	case "fetch_error":
		return 502
	case "llm_error", "config_error":
		return 500
	default:
		return 500
	}
}

// writeCrawlerError 把引擎错误写成前端认识的形状
//
// challenge_required 必须原样带 details，challengeId 与 proxyUrl 在里面，前端靠它渲染验证 iframe
func writeCrawlerError(w http.ResponseWriter, err error) {
	engineErr, ok := err.(*crawler.EngineError)
	if !ok {
		httpx.InternalError(w, "crawler", err)
		return
	}
	if engineErr.Code == "challenge_required" {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(engineErr.ToMap())
		return
	}
	httpx.Fail(w, crawlerErrorStatus(engineErr.Code), engineErr.Message)
}
