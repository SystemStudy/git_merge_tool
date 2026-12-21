import React from 'react';
import { Button } from 'antd';

// 每个工作区视图独立恢复，保留侧栏和其他已打开项目的状态。
export default class WorkspaceErrorBoundary extends React.Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error, info) {
    const cause = error?.cause ? `\n原因：${error.cause}` : '';
    console.error(`[WorkspaceErrorBoundary] ${this.props.viewName}\n${error?.stack || error}${cause}\n${info.componentStack}`);
  }

  render() {
    if (!this.state.failed) return this.props.children;

    return (
      <div className="canvas-empty" role="alert">
        <div className="canvas-empty-title">{this.props.viewName} 显示异常</div>
        <Button onClick={() => this.setState({ failed: false })}>重新加载视图</Button>
      </div>
    );
  }
}
