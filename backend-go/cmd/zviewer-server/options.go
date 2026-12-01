package main

import (
	"bytes"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"strconv"

	"zviewer/backend/internal/config"
)

// tlsQuietWriter 丢弃 TLS 握手失败日志，端口扫描会刷出大量这类行
// 需要排障时设 ZVIEWER_LOG_TLS=1 全量输出
type tlsQuietWriter struct{ out io.Writer }

func (w tlsQuietWriter) Write(p []byte) (int, error) {
	if os.Getenv("ZVIEWER_LOG_TLS") != "1" && bytes.Contains(p, []byte("TLS handshake error")) {
		return len(p), nil
	}
	return w.out.Write(p)
}

// httpErrorLog 供 http.Server.ErrorLog 使用，走标准 logger 的输出目标
// 桌面壳把 stderr 收进 desktop.log
func httpErrorLog() *log.Logger {
	return log.New(tlsQuietWriter{out: log.Writer()}, "", 0)
}

func listenAddr(cfg *config.Config) string {
	if cfg.Host == "" {
		// 不指定 host 时监听双栈
		return fmt.Sprintf(":%d", cfg.Port)
	}
	// IPv6 字面量必须加方括号，HOST="::" 直接拼会得到 ":::3333"，Listen 失败
	// start-prod.ps1 就用 HOST="::" 显式要双栈
	return net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port))
}

func journalLabel(wal bool) string {
	if wal {
		return "WAL（默认）"
	}
	return "delete（SQLITE_WAL=0 显式关闭）"
}
