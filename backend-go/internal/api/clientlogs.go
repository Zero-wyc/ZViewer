package api

import (
	"fmt"
	"io"
	"math"
	"net/http"
	"strconv"

	"zviewer/backend/internal/auth"
	"zviewer/backend/internal/clientlog"
	"zviewer/backend/internal/httpx"
)

// maxClientLogBody 上报体上限 4MB
const maxClientLogBody int64 = 4 << 20

// registerClientLogRoutes 挂载前端控制台日志上报端点，不强制鉴权
// 未登录和游客的报错最需要收集；有登录态时解析 userId 附到日志，失败按匿名
func (s *Server) registerClientLogRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/client-logs", s.handleClientLogs)
}

func (s *Server) handleClientLogs(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxClientLogBody))
	if err != nil {
		httpx.BadRequest(w, "读取请求体失败")
		return
	}
	entries := clientlog.UnmarshalBatch(body)
	if len(entries) == 0 {
		httpx.BadRequest(w, "entries 必须是数组")
		return
	}

	userID := s.userIDFromCookie(r)
	for i := range entries {
		if uid := userIDStringOf(entries[i].UserID); uid == "" {
			if userID != "" {
				entries[i].UserID = userID
			}
		}
	}

	// 异步写盘，避免拖慢上报响应
	go clientlog.WriteAll(s.Cfg.ProjectRoot, entries)

	w.WriteHeader(http.StatusNoContent)
}

// userIDFromCookie 逐个候选校验访问令牌并返回用户 ID，失败为空串
func (s *Server) userIDFromCookie(r *http.Request) string {
	for _, token := range auth.AccessTokenCandidates(r) {
		claims, err := s.Auth.Manager.VerifyAccess(token)
		if err != nil {
			continue
		}
		return itoa64(claims.UserID)
	}
	return ""
}

// userIDStringOf 把上报里的 userId 归一成字符串，整数不带小数尾
func userIDStringOf(v any) string {
	switch val := v.(type) {
	case nil:
		return ""
	case string:
		return val
	case float64:
		if val == math.Trunc(val) {
			return strconv.FormatInt(int64(val), 10)
		}
		return strconv.FormatFloat(val, 'f', -1, 64)
	default:
		return fmt.Sprint(val)
	}
}
