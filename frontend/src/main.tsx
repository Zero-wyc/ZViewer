import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import { ThemeProvider } from '@/components/ThemeProvider'
import { initClientLogger } from '@/lib/clientLogger'
import { installMediaDebugProbe } from '@/lib/media-debug'
import { bootstrapDesktopWindowAuth } from '@/lib/desktopWindow'
import { installShellReload } from '@/lib/shellReload'
import App from './App'
import './index.css'

// 初始化浏览器控制台日志上报：拦截 console 与未捕获异常，批量发送到后端写入 log/frontend-console.log
initClientLogger({ minLevel: 'debug' })

// 媒体诊断探针：localStorage.zviewer-media-debug === '1' 时抓取 play/pause/src 调用堆栈，__mediaDump() 导出
installMediaDebugProbe()

// 桌面端独立评论窗口：登录票据在 URL 里，必须首帧前写入本地存储，AuthInitializer 的 /api/auth/me 才带身份
bootstrapDesktopWindowAuth()

// 桌面壳顶栏的「刷新网页端」：壳发消息，页面自己重载，保住当前路由与房间
installShellReload()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <BrowserRouter
      future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
    >
      <ThemeProvider>
        <App />
      </ThemeProvider>
    </BrowserRouter>
  </React.StrictMode>
)
