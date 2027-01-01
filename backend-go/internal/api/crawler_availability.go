package api

// 管理端可用性检测：对每条规则、每个内置库源跑一次真实搜索，失败项交给界面标红
//
// 判据是搜索不报错而非搜到结果：关键词没命中不代表源坏了，
// 403、规则脚本异常、上游超时才会体现在 error 里

import (
	"context"
	"errors"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"zviewer/backend/internal/httpx"
)

var errCrawlerSourceMissing = errors.New("源已不存在或配置已变更")

const (
	crawlerProbeKeywordDefault = "动漫"
	// 探测超时必须大于各执行器的最坏耗时，否则慢源会先被探测判超时、再被「自动移除」误删：
	// 爬虫抓取 25s × (1 次重试 + 1) + 退避 ≈ 50.6s，TVBox 单站 15s 且会依次尝试 ac=videolist / detail，
	// hghub 单次请求 20s。这里取 60s 覆盖全部执行器。
	crawlerProbeTimeout = 60 * time.Second
	// 探测总预算要留够「慢源逐个跑到超时」的时间，单个源 60s、并发 4，最坏情况远不止 3 分钟
	crawlerProbeTimeoutBudget = 10 * time.Minute
	crawlerProbeConcurrency   = 4
)

type crawlerAvailabilityBody struct {
	// Kind 取 rules 或 sources，前者查本地站点规则，后者查内置库来源
	Kind string `json:"kind"`
	// Library 仅 sources 模式有效，限定来源库，空表示全部
	Library string `json:"library"`
	// IDs 只查这些 id，空表示全部
	IDs []string `json:"ids"`
	// Keyword 探测用关键词，空则用默认词
	Keyword string `json:"keyword"`
}

type crawlerAvailabilityItem struct {
	ID      string `json:"id"`
	Library string `json:"library,omitempty"`
	Name    string `json:"name"`
	OK      bool   `json:"ok"`
	// Error 失败原因，停用的规则填「已停用，跳过检测」，界面按中性状态显示
	Error string `json:"error,omitempty"`
}

func (s *Server) handleCrawlerAvailability(w http.ResponseWriter, r *http.Request) {
	var body crawlerAvailabilityBody
	if err := httpx.DecodeJSON(r, &body); err != nil {
		httpx.BadRequest(w, "请求体不是有效 JSON")
		return
	}
	keyword := strings.TrimSpace(body.Keyword)
	if keyword == "" {
		keyword = crawlerProbeKeywordDefault
	}
	ctx, cancel := context.WithTimeout(r.Context(), crawlerProbeTimeoutBudget)
	defer cancel()

	var items []crawlerAvailabilityItem
	switch strings.ToLower(strings.TrimSpace(body.Kind)) {
	case "rules":
		items = s.probeCrawlerRules(ctx, body.IDs, keyword)
	case "sources":
		items = s.probeCrawlerSources(ctx, body.Library, body.IDs, keyword)
	default:
		httpx.BadRequest(w, "未知的可用性检测类型")
		return
	}
	httpx.OK(w, map[string]any{
		"success": true, "items": items, "keyword": keyword,
	})
}

// probeWithTimeout 给搜索套超时；超时后底层请求仍会跑完，结果直接丢弃
func probeWithTimeout(ctx context.Context, search func(context.Context) error) (string, bool) {
	probeCtx, cancel := context.WithTimeout(ctx, crawlerProbeTimeout)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- search(probeCtx) }()
	select {
	case err := <-done:
		if err != nil {
			return err.Error(), false
		}
		return "", true
	case <-probeCtx.Done():
		return "检测超时", false
	}
}

func wantedCrawlerIDs(ids []string, id string) bool {
	if len(ids) == 0 {
		return true
	}
	for _, wanted := range ids {
		if strings.TrimSpace(wanted) == id {
			return true
		}
	}
	return false
}

func (s *Server) probeCrawlerRules(ctx context.Context, ids []string, keyword string) []crawlerAvailabilityItem {
	bundle := localBundle()
	service := localCrawler()
	if bundle == nil || service == nil {
		return []crawlerAvailabilityItem{{ID: "", Name: "本地规则", OK: false, Error: "本地引擎未初始化"}}
	}
	rules := bundle.Store.List(true)
	items := make([]crawlerAvailabilityItem, 0, len(rules))
	for _, rule := range rules {
		if !wantedCrawlerIDs(ids, rule.ID) {
			continue
		}
		items = append(items, crawlerAvailabilityItem{ID: rule.ID, Name: rule.Name})
	}

	semaphore := make(chan struct{}, crawlerProbeConcurrency)
	var wg sync.WaitGroup
	for index := range items {
		ruleID := items[index].ID
		if ruleID == "" {
			continue
		}
		// 停用规则不参与搜片，跳过探测
		disabled := false
		for _, rule := range rules {
			if rule.ID == ruleID {
				disabled = !rule.Enabled
				break
			}
		}
		if disabled {
			items[index].OK = true
			items[index].Error = "已停用，跳过检测"
			continue
		}
		wg.Add(1)
		go func(index int) {
			defer wg.Done()
			semaphore <- struct{}{}
			defer func() { <-semaphore }()
			reason, ok := probeWithTimeout(ctx, func(context.Context) error {
				// 只读搜索，避免检测触发 LLM 改写规则
				_, err := service.SearchReadOnly(ruleID, keyword, "", "root", 3, nil)
				return err
			})
			items[index].OK = ok
			items[index].Error = reason
		}(index)
	}
	wg.Wait()
	return items
}

func (s *Server) probeCrawlerSources(ctx context.Context, library string, ids []string, keyword string) []crawlerAvailabilityItem {
	libraries := []string{crawlerLibraryAniSubs, crawlerLibraryKazumi, crawlerLibraryCMS, crawlerLibraryHghub}
	if wanted := strings.TrimSpace(library); wanted != "" {
		found := false
		for _, item := range libraries {
			if item == wanted {
				libraries = []string{item}
				found = true
				break
			}
		}
		if !found {
			log.Printf("[availability] 未知来源库: %s", library)
			return nil
		}
	}

	items := make([]crawlerAvailabilityItem, 0, 32)
	addSources := func(library string, sources []sourceNameID) {
		for _, source := range sources {
			if !wantedCrawlerIDs(ids, source.ID) {
				continue
			}
			items = append(items, crawlerAvailabilityItem{
				ID: source.ID, Library: library, Name: source.Name,
			})
		}
	}

	for _, name := range libraries {
		switch name {
		case crawlerLibraryAniSubs:
			sources := s.AniSubs.List(ctx)
			rows := make([]sourceNameID, 0, len(sources))
			for _, source := range sources {
				rows = append(rows, sourceNameID{ID: source.ID, Name: source.Name})
			}
			addSources(name, rows)
		case crawlerLibraryKazumi:
			sources, err := s.Kazumi.List(ctx)
			if err != nil {
				items = append(items, crawlerAvailabilityItem{Library: name, Name: "Kazumi", OK: false, Error: err.Error()})
				continue
			}
			rows := make([]sourceNameID, 0, len(sources))
			for _, source := range sources {
				rows = append(rows, sourceNameID{ID: source.ID, Name: source.Name})
			}
			addSources(name, rows)
		case crawlerLibraryCMS:
			sources, err := s.CMS.Sources(ctx)
			if err != nil {
				items = append(items, crawlerAvailabilityItem{Library: name, Name: "TVBox", OK: false, Error: err.Error()})
				continue
			}
			rows := make([]sourceNameID, 0, len(sources))
			for _, source := range sources {
				rows = append(rows, sourceNameID{ID: source.ID, Name: source.Name})
			}
			addSources(name, rows)
		case crawlerLibraryHghub:
			if s.HGHub == nil {
				continue
			}
			plugins, err := s.HGHub.List()
			if err != nil {
				items = append(items, crawlerAvailabilityItem{Library: name, Name: "HGhub", OK: false, Error: err.Error()})
				continue
			}
			rows := make([]sourceNameID, 0, len(plugins))
			for _, plugin := range plugins {
				if !plugin.Enabled {
					continue
				}
				rows = append(rows, sourceNameID{ID: plugin.Meta.ID, Name: plugin.Meta.Name})
			}
			addSources(name, rows)
		}
	}

	semaphore := make(chan struct{}, crawlerProbeConcurrency)
	var wg sync.WaitGroup
	for index := range items {
		item := &items[index]
		var search func(context.Context) error
		switch item.Library {
		case crawlerLibraryAniSubs:
			search = func(ctx context.Context) error {
				provider := s.AniSubs.Get(ctx, item.ID)
				if provider == nil {
					return errCrawlerSourceMissing
				}
				_, err := provider.Search(ctx, keyword)
				return err
			}
		case crawlerLibraryKazumi:
			search = func(ctx context.Context) error {
				provider, err := s.Kazumi.Get(ctx, item.ID)
				if err != nil || provider == nil {
					return errCrawlerSourceMissing
				}
				_, err = provider.Search(ctx, keyword)
				return err
			}
		case crawlerLibraryCMS:
			search = func(ctx context.Context) error {
				providers, err := s.CMS.Providers(ctx)
				if err != nil {
					return err
				}
				for _, provider := range providers {
					if provider.Site.Key == item.ID {
						// 普通 Search 会把 403 和超时吞成空结果，这里用透出错误的探测路径
						_, err = provider.SearchProbe(ctx, keyword)
						return err
					}
				}
				return errCrawlerSourceMissing
			}
		case crawlerLibraryHghub:
			search = func(ctx context.Context) error {
				_, err := s.HGHub.Search(ctx, item.ID, keyword, 3)
				return err
			}
		default:
			continue
		}
		wg.Add(1)
		go func(item *crawlerAvailabilityItem, search func(context.Context) error) {
			defer wg.Done()
			semaphore <- struct{}{}
			defer func() { <-semaphore }()
			reason, ok := probeWithTimeout(ctx, search)
			item.OK = ok
			item.Error = reason
		}(item, search)
	}
	wg.Wait()
	return items
}

type sourceNameID struct {
	ID   string
	Name string
}
