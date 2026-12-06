package api_test

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
)

// gqlQuery 是批量 GQL 请求里的一条查询。
//
// 解析现在会把只依赖同一个入参的查询合并成一次数组请求（例如频道信息 +
// 取流令牌、录播信息 + 令牌），所以测试桩必须按条响应，不能假设「一次请求
// 只带一条查询」。
type gqlQuery struct {
	OperationName string `json:"operationName"`
	Query         string `json:"query"`
}

// readGQLBatch 读出批量 GQL 请求体。
func readGQLBatch(r *http.Request) []gqlQuery {
	raw, _ := io.ReadAll(r.Body)
	var reqs []gqlQuery
	if err := json.Unmarshal(raw, &reqs); err != nil {
		return nil
	}
	return reqs
}

// gqlBatchResponse 按每条查询构造 data，拼成数组响应体。
//
// dataFor 返回原始 JSON 片段（"null" 表示该条没有数据）。
func gqlBatchResponse(reqs []gqlQuery, dataFor func(gqlQuery) string) string {
	parts := make([]string, 0, len(reqs))
	for _, q := range reqs {
		data := dataFor(q)
		if data == "" {
			data = "null"
		}
		parts = append(parts, `{"data":`+data+`}`)
	}
	return "[" + strings.Join(parts, ",") + "]"
}
