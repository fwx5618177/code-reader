import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { ThemeProvider } from './theme';
import { PluginHost } from './components/PluginHost';
import { listenForFlushRequests } from './services/flushRegistry';
import { automaticPreferences } from './services/automaticPreferences';

// 全局样式
import './styles/global.scss';

// 响应主进程在切换知识库、关闭窗口、退出前发出的落盘请求；与页面同生命周期，无需取消
listenForFlushRequests();
automaticPreferences.attach();

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('Failed to find the root element');

const root = ReactDOM.createRoot(rootElement);

root.render(
  <React.StrictMode>
    <ThemeProvider>
      {/* 插件宿主：初始化插件、授权对话框与命令面板，包裹整个应用，专注模式下同样可用 */}
      <PluginHost>
        <App />
      </PluginHost>
    </ThemeProvider>
  </React.StrictMode>
);
