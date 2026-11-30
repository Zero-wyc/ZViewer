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

// 本文件是启动期的 HTTP/日志基建：TLS 噪声日志过滤、错误 logger、
// 监听地址拼装与 journal 模式文案。与业务装配无关，独立成文件。

// tlsQuietWriter 过滤 HTTP 服务的高频 TLS 握手失败日志。
//
// 端口扫描、错误 SNI、证书预检都会在 HTTPS 端口留下
// "TLS handshake error from …" 行，一轮扫描就能刷几十上百条、把控制台日志顶满。
// 默认丢弃；需要排障时设 ZVIEWER_LOG_TLS=1 全量输出。
type tlsQuietWriter struct{ out io.Writer }

func (w tlsQuietWriter) Write(p []byte) (int, error) {
	if os.Getenv("ZVIEWER_LOG_TLS") != "1" && bytes.Contains(p, []byte("TLS handshake error")) {
		return len(p), nil
	}
	return w.out.Write(p)
}

// httpErrorLog 返回给 http.Server.ErrorLog 用的 logger（走标准 logger 的输出目标，
// 桌面壳会把 stderr 收进 desktop.log）。
func httpErrorLog() *log.Logger {
	return log.New(tlsQuietWriter{out: log.Writer()}, "", 0)
}

func listenAddr(cfg *config.Config) string {
	if cfg.Host == "" {
		// 不指定 host 时监听双栈，与 Node 版默认行为一致
		return fmt.Sprintf(":%d", cfg.Port)
	}
	// IPv6 字面量必须加方括号：HOST="::" 直接拼会得到 ":::3333"，Listen 直接失败。
	// start-prod.ps1 就是显式设 HOST="::" 来要双栈，Node 版能接受这种写法。
	return net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port))
}

func journalLabel(wal bool) string {
	if wal {
		return "WAL（默认）"
	}
	return "delete（SQLITE_WAL=0 显式关闭）"
}
