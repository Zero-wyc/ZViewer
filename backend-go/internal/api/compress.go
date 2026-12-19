package api

import (
	"bufio"
	"compress/gzip"
	"errors"
	"net"
	"net/http"
	"strconv"
	"strings"
)

// gzipResponses 压缩 /api/ 下的 JSON / 文本响应；对 SSE、WebSocket 升级、
// Range、已带 Content-Encoding 的响应直接放行，避免破坏流式与字节区间语义。
func (s *Server) gzipResponses(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead ||
			!strings.HasPrefix(r.URL.Path, "/api/") ||
			r.Header.Get("Range") != "" ||
			r.Header.Get("Upgrade") != "" ||
			strings.Contains(strings.ToLower(r.Header.Get("Connection")), "upgrade") ||
			!acceptsGzip(r.Header.Get("Accept-Encoding")) {
			next.ServeHTTP(w, r)
			return
		}
		rw := &gzipResponseWriter{ResponseWriter: w}
		defer rw.close()
		next.ServeHTTP(rw, r)
	})
}

func acceptsGzip(header string) bool {
	for _, part := range strings.Split(header, ",") {
		pieces := strings.Split(strings.TrimSpace(part), ";")
		if !strings.EqualFold(strings.TrimSpace(pieces[0]), "gzip") {
			continue
		}
		if len(pieces) > 1 {
			for _, param := range pieces[1:] {
				kv := strings.SplitN(strings.TrimSpace(param), "=", 2)
				if len(kv) == 2 && strings.EqualFold(strings.TrimSpace(kv[0]), "q") {
					if q, err := strconv.ParseFloat(strings.TrimSpace(kv[1]), 64); err == nil && q <= 0 {
						return false
					}
				}
			}
		}
		return true
	}
	return false
}

func compressibleContentType(contentType string) bool {
	base := strings.ToLower(strings.TrimSpace(strings.SplitN(contentType, ";", 2)[0]))
	if base == "" || base == "text/event-stream" {
		return false
	}
	// 只压 API 的 JSON 响应：静态资源已有构建期 brotli，文本文件/流式代理
	// 走 text/* 会带来无意义 CPU 与缓冲风险。
	return base == "application/json" || strings.HasSuffix(base, "+json")
}

type gzipResponseWriter struct {
	http.ResponseWriter
	gz          *gzip.Writer
	wroteHeader bool
	compress    bool
	closed      bool
}

func (w *gzipResponseWriter) decideHeader(status int) {
	if w.compress || w.wroteHeader {
		return
	}
	w.wroteHeader = true
	if status < 200 || status == http.StatusNoContent || status == http.StatusNotModified ||
		w.Header().Get("Content-Encoding") != "" ||
		!compressibleContentType(w.Header().Get("Content-Type")) {
		w.ResponseWriter.WriteHeader(status)
		return
	}
	header := w.Header()
	header.Del("Content-Length")
	header.Set("Content-Encoding", "gzip")
	header.Add("Vary", "Accept-Encoding")
	w.compress = true
	w.ResponseWriter.WriteHeader(status)
	w.gz = gzip.NewWriter(w.ResponseWriter)
}

func (w *gzipResponseWriter) WriteHeader(status int) {
	if w.wroteHeader {
		return
	}
	w.decideHeader(status)
}

func (w *gzipResponseWriter) Write(p []byte) (int, error) {
	if !w.wroteHeader {
		w.decideHeader(http.StatusOK)
	}
	if w.gz != nil {
		return w.gz.Write(p)
	}
	return w.ResponseWriter.Write(p)
}

func (w *gzipResponseWriter) Flush() {
	if w.gz != nil {
		_ = w.gz.Flush()
	}
	if flusher, ok := w.ResponseWriter.(http.Flusher); ok {
		flusher.Flush()
	}
}

func (w *gzipResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hijacker, ok := w.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("底层 ResponseWriter 不支持 Hijack")
	}
	return hijacker.Hijack()
}

// Unwrap 供 http.ResponseController 穿透读取 SetWriteDeadline 等能力。
func (w *gzipResponseWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *gzipResponseWriter) close() {
	if w.closed {
		return
	}
	w.closed = true
	if w.gz != nil {
		_ = w.gz.Close()
	}
}
