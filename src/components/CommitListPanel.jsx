/**
 * 提交列表面板组件 - 从 MainWorkspace.js 中抽取
 * 包含搜索栏、过滤按钮、虚拟列表渲染、加载更多
 */
import React from 'react';
import {
  Input,
  Button,
  Space,
  Spin,
} from 'antd';
import {
  SearchOutlined,
  UserOutlined,
  ClearOutlined,
  ReloadOutlined,
  CloseCircleOutlined,
  MergeCellsOutlined,
} from '@ant-design/icons';
import { CommitItem } from './CommitList';

const { Search } = Input;

const CommitListPanel = ({
  searchText,
  setSearchText,
  showMyCommits,
  setShowMyCommits,
  loading,
  loadingMore,
  hasMoreCommits,
  filteredCommits,
  selectedCommitsSet,
  toggleCommitSelection,
  handleRefreshRemote,
  loadMoreCommits,
  commitsListRef,
  onClearSelection,
  onSquashCommits,
  remoteRefreshing,
}) => {
  return (
    <div className="commits-section">
      <div className="commits-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <Search
            placeholder="搜索提交..."
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            style={{ width: 300 }}
            prefix={<SearchOutlined />}
          />
          {selectedCommitsSet.size > 0 && (
            <span style={{ fontSize: '13px', color: 'var(--app-accent)', whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
              已选中 {selectedCommitsSet.size} 条记录
              <CloseCircleOutlined
                style={{ cursor: 'pointer', fontSize: '14px', color: 'var(--app-text-secondary)' }}
                onClick={() => onClearSelection?.()}
                title="取消全部选中"
              />
            </span>
          )}
          {selectedCommitsSet.size > 1 && (
            <Button
              size="small"
              icon={<MergeCellsOutlined />}
              onClick={() => onSquashCommits?.()}
              title="把选中的连续提交压缩成一条"
            >
              合并提交
            </Button>
          )}
        </div>
        <Space>
          <Button 
            icon={<UserOutlined />}
            type={showMyCommits ? 'primary' : 'default'}
            onClick={() => setShowMyCommits(!showMyCommits)}
          >
            我的提交
          </Button>
          <Button
            icon={<ClearOutlined />}
            onClick={() => {
              setSearchText('');
              setShowMyCommits(false);
            }}
          >
            清空
          </Button>
          {/* 点击后先探测远程是否有更新：无更新弹窗提示，有更新才 fetch；
              探测与同步期间只在本按钮上显示 loading */}
          <Button
            icon={<ReloadOutlined />}
            onClick={handleRefreshRemote}
            loading={remoteRefreshing}
          >
            刷新远程提交记录
          </Button>
        </Space>
      </div>

      <div 
        ref={commitsListRef}
        className="commits-list"
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          overflowX: 'hidden'
        }}
        onScroll={(e) => {
          const { scrollTop, scrollHeight, clientHeight } = e.target;
          
          // 优化：滚动到距离底部200px时加载更多
          if (scrollTop + clientHeight >= scrollHeight - 200 && !loadingMore && hasMoreCommits) {
            loadMoreCommits();
          }
        }}
      >
        {loading && filteredCommits.length === 0 && (
          <div style={{ textAlign: 'center', padding: '40px', color: 'var(--app-text-secondary)' }}>
            <Spin />
            <div style={{ marginTop: 12, fontSize: 13 }}>正在加载提交记录...</div>
          </div>
        )}
        
        {filteredCommits.length === 0 && !loading && (
          <div style={{ textAlign: 'center', padding: '40px', color: 'var(--app-text-secondary)' }}>
            暂无提交记录
          </div>
        )}
        
        {filteredCommits.length > 0 && (
          filteredCommits.map((commit) => (
            <CommitItem
              key={commit.hash}
              commit={commit}
              isSelected={selectedCommitsSet.has(commit.hash)}
              onToggle={toggleCommitSelection}
            />
          ))
        )}
        
        {loadingMore && (
          <div style={{ textAlign: 'center', padding: '20px' }}>
            <Spin size="small" tip="加载更多..." />
          </div>
        )}
        
        {!hasMoreCommits && filteredCommits.length > 0 && (
          <div style={{ textAlign: 'center', padding: '20px', color: 'var(--app-text-secondary)', fontSize: '12px' }}>
            已加载全部提交记录
          </div>
        )}
      </div>
    </div>
  );
};

export default CommitListPanel;
