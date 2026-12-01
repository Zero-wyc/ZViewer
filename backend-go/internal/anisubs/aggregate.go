package anisubs

import (
	"context"
	"fmt"
	"log"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

// 「全部站点」聚合搜索
//
// 一个关键词并发打到所有数据源，合并成一份列表：同名只留一条，每条记下来源站点
// 与其他也命中该标题的站点，界面据此标注来源
//
// 与 internal/cms 的 SearchAll 有三处差别：按层轮转合并（各站第 1 条、各站第 2 条…），
// 避免前面几个源占满列表；设总预算与并发上限，避免被最慢的站拖到 20s 超时；
// 只有全部站点失败才算错误，单站失败是常态
const (
	// aggregateBudget 是整次聚合搜索的时间预算，到点带已有结果返回，慢站结果缺席
	//
	// 默认订阅 18 个源、并发 8，正常站点 1~3s 返回，两轮多点就跑完
	aggregateBudget = 10 * time.Second
	// aggregateConcurrency 是同时在跑的站点抓取数
	aggregateConcurrency = 8
	// aggregateMaxResults 是合并后的条数上限
	//
	// 合并是轮转的，截断不会让某个站点整体消失
	aggregateMaxResults = 120
)

// AggregateResult 是聚合搜索的一条结果
//
// 内嵌 SearchResult：id 仍是站点内的主体 id，source 是真实站点 key，选集与解析据此路由
type AggregateResult struct {
	SearchResult

	// SourceName 是这条结果来自哪个站点，只用于显示
	SourceName string `json:"sourceName"`
	// AltSources 是同样命中这个标题的其他站点名
	//
	// 只给名字不给 id：聚合列表同名只留一条，这里只需表达这个片子不止一个站有
	AltSources []string `json:"altSources,omitempty"`
}

// aggregateSource 是聚合时用到的站点身份，id 用于路由，name 用于显示
type aggregateSource struct {
	ID   string
	Name string
}

// aggregateTitleNoise 是标题归一化时忽略的空白、标点与符号
var aggregateTitleNoise = regexp.MustCompile(`[\s\p{P}\p{S}]+`)

// normalizeAggregateTitle 把标题转小写并去掉空白、标点与符号
//
// 用来判断不同站点给的标题是不是同一部番：`孤独摇滚！` 与 `孤独摇滚` 归一化后相同
func normalizeAggregateTitle(title string) string {
	return aggregateTitleNoise.ReplaceAllString(strings.ToLower(strings.TrimSpace(title)), "")
}

// mergeAggregate 把各站点的结果轮转合并去重
//
// perSource[i] 对应 sources[i] 的结果，失败或没搜到是 nil。空标题与空 id 丢弃；
// 归一化标题相同只留先出现的一条，后出现的站点名记进 AltSources；
// 先出现的那条缺封面或简介时用后面那条补齐
func mergeAggregate(sources []aggregateSource, perSource [][]SearchResult) []AggregateResult {
	merged := make([]AggregateResult, 0, 32)
	index := make(map[string]int, 32)

	for depth := 0; ; depth++ {
		anyLeft := false
		for position, items := range perSource {
			if depth >= len(items) {
				continue
			}
			anyLeft = true
			item := items[depth]
			title := strings.TrimSpace(item.Title)
			if title == "" || item.ID == "" {
				continue
			}
			if item.Source == "" {
				item.Source = sources[position].ID
			}
			item.Title = title

			key := normalizeAggregateTitle(title)
			if at, ok := index[key]; ok {
				existing := &merged[at]
				if existing.Cover == nil {
					existing.Cover = item.Cover
				}
				if existing.Description == nil {
					existing.Description = item.Description
				}
				name := sources[position].Name
				if name != "" && name != existing.SourceName && !slices.Contains(existing.AltSources, name) {
					existing.AltSources = append(existing.AltSources, name)
				}
				continue
			}

			index[key] = len(merged)
			merged = append(merged, AggregateResult{
				SearchResult: item,
				SourceName:   sources[position].Name,
			})
			if len(merged) >= aggregateMaxResults {
				return merged
			}
		}
		if !anyLeft {
			return merged
		}
	}
}

// SearchAll 聚合搜索全部数据源
func (s *Service) SearchAll(ctx context.Context, keyword string) ([]AggregateResult, error) {
	trimmed := strings.TrimSpace(keyword)
	if trimmed == "" {
		return []AggregateResult{}, nil
	}
	providers := s.load(ctx)
	if len(providers) == 0 {
		return []AggregateResult{}, nil
	}

	searchCtx, cancel := context.WithTimeout(ctx, aggregateBudget)
	defer cancel()

	perSource := make([][]SearchResult, len(providers))
	failures := make([]error, len(providers))
	slots := make(chan struct{}, aggregateConcurrency)
	var wg sync.WaitGroup
	for index, provider := range providers {
		wg.Add(1)
		go func(index int, provider builtProvider) {
			defer wg.Done()
			slots <- struct{}{}
			defer func() { <-slots }()
			items, err := provider.Provider.Search(searchCtx, trimmed)
			if err != nil {
				failures[index] = err
				log.Printf("[anisubs] 聚合搜索失败 %s: %v", provider.Provider.Name(), err)
				return
			}
			perSource[index] = items
		}(index, provider)
	}
	wg.Wait()

	sources := make([]aggregateSource, len(providers))
	for index, provider := range providers {
		sources[index] = aggregateSource{ID: provider.ID, Name: provider.Provider.Name()}
	}
	results := mergeAggregate(sources, perSource)
	if len(results) > 0 {
		return results, nil
	}
	// 没有结果时区分两种情况：全部站点失败要报错，站点正常但确实没搜到则返回空
	if err := allFailed(failures); err != nil {
		return nil, err
	}
	return results, nil
}

// allFailed 在每一个站点都失败时返回第一个错误，否则返回 nil
func allFailed(failures []error) error {
	var first error
	for _, err := range failures {
		if err == nil {
			return nil
		}
		if first == nil {
			first = err
		}
	}
	if first == nil {
		return nil
	}
	return fmt.Errorf("所有数据源搜索失败：%v", first)
}

// aggregateCall 是一次进行中的聚合搜索，用于合并并发请求
type aggregateCall struct {
	done    chan struct{}
	results []AggregateResult
	err     error
}

// SearchAllCoalesced 合并同一关键词的并发聚合搜索
//
// 同时搜同一个词只抓一遍：先到的真正去抓，后面的等它出结果，与 internal/cms 的同名方法一致
func (s *Service) SearchAllCoalesced(ctx context.Context, keyword string) ([]AggregateResult, error) {
	key := strings.TrimSpace(keyword)

	s.aggregateMu.Lock()
	if call, ok := s.aggregateInflight[key]; ok {
		s.aggregateMu.Unlock()
		// 等待时响应自身请求的取消，客户端断开后不再挂着
		select {
		case <-call.done:
			return call.results, call.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	call := &aggregateCall{done: make(chan struct{})}
	if s.aggregateInflight == nil {
		s.aggregateInflight = make(map[string]*aggregateCall, 4)
	}
	s.aggregateInflight[key] = call
	s.aggregateMu.Unlock()

	results, err := s.SearchAll(ctx, key)

	s.aggregateMu.Lock()
	call.results, call.err = results, err
	delete(s.aggregateInflight, key)
	close(call.done)
	s.aggregateMu.Unlock()
	return results, err
}
