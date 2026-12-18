package api

import (
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestGzipResponsesJSON(t *testing.T) {
	handler := (&Server{}).gzipResponses(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_, _ = io.WriteString(w, `{"success":true,"message":"`+strings.Repeat("压缩内容", 50)+`"}`)
	}))
	server := httptest.NewServer(handler)
	defer server.Close()

	transport := &http.Transport{DisableCompression: true}
	client := &http.Client{Transport: transport}
	request, _ := http.NewRequest(http.MethodGet, server.URL+"/api/test", nil)
	request.Header.Set("Accept-Encoding", "gzip")
	response, err := client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.Header.Get("Content-Encoding") != "gzip" {
		t.Fatalf("Content-Encoding=%q, want gzip", response.Header.Get("Content-Encoding"))
	}
	if !strings.Contains(strings.Join(response.Header.Values("Vary"), ","), "Accept-Encoding") {
		t.Fatalf("missing Vary: %v", response.Header.Values("Vary"))
	}
	reader, err := gzip.NewReader(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(reader)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(body), "压缩内容") {
		t.Fatalf("decompressed body missing payload: %q", body)
	}
}

func TestGzipResponsesSkipsSSEAndUnsupported(t *testing.T) {
	handler := (&Server{}).gzipResponses(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "sse") {
			w.Header().Set("Content-Type", "text/event-stream")
			flusher, _ := w.(http.Flusher)
			_, _ = io.WriteString(w, "data: hi\n\n")
			if flusher != nil {
				flusher.Flush()
			}
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write([]byte("binary"))
	}))
	server := httptest.NewServer(handler)
	defer server.Close()
	client := &http.Client{Transport: &http.Transport{DisableCompression: true}}

	for _, path := range []string{"/api/sse", "/api/binary"} {
		request, _ := http.NewRequest(http.MethodGet, server.URL+path, nil)
		request.Header.Set("Accept-Encoding", "gzip")
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(response.Body)
		response.Body.Close()
		if response.Header.Get("Content-Encoding") == "gzip" {
			t.Fatalf("%s should not be compressed", path)
		}
		if len(body) == 0 {
			t.Fatalf("%s lost body", path)
		}
	}

	// 未声明 Accept-Encoding: gzip 的客户端拿到原始响应
	request, _ := http.NewRequest(http.MethodGet, server.URL+"/api/sse", nil)
	response, err := client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.Header.Get("Content-Encoding") != "" {
		t.Fatal("unexpected encoding without Accept-Encoding")
	}
}
