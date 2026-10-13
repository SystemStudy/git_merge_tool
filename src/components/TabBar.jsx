import React, { useRef } from 'react';
import { PlusOutlined, CloseOutlined, AppstoreAddOutlined } from '@ant-design/icons';
import { Tooltip } from 'antd';
import './TabBar.css';

/**
 * 多页签栏：每个已打开的项目 / 新建页签占一个页签，最右侧固定一个加号图标
 * 页签宽度均分（一个占 100%、两个各 50%……），永不溢出、无需滚动条
 * 点击加号打开“新建页签”（项目选择器），点击其中未打开的项目追加为项目页签
 */
const TabBar = ({ tabs, activeKey, onSelect, onClose, onAdd, style }) => {
  const barRef = useRef(null);

  // Tooltip 浮层渲染在页签栏内部（而非 document.body），
  // 避免浮层绝对定位超出视口时撑大 body 滚动区域、引发滚动条闪烁
  const getPopupContainer = () => barRef.current;

  return (
    <div className="tab-bar" style={style} ref={barRef}>
      <div className="tab-bar-tabs">
        {tabs.map((tab) => (
          <div
            key={tab.key}
            className={`tab-item ${tab.key === activeKey ? 'tab-item-active' : ''}`}
            onClick={() => onSelect(tab.key)}
            title={tab.kind === 'picker' ? '打开未打开的项目' : tab.path}
          >
            {tab.kind === 'picker' && (
              <AppstoreAddOutlined className="tab-icon" />
            )}
            <span className="tab-label">
              {tab.kind === 'picker' ? '新建页签' : (tab.info?.name || tab.path)}
            </span>
            <Tooltip title="关闭页签" mouseEnterDelay={0.5} getPopupContainer={getPopupContainer}>
              <span
                className="tab-close"
                onClick={(e) => {
                  e.stopPropagation();
                  onClose(tab.key);
                }}
              >
                <CloseOutlined />
              </span>
            </Tooltip>
          </div>
        ))}
      </div>
      <Tooltip title="新建页签" mouseEnterDelay={0.5} getPopupContainer={getPopupContainer}>
        <div className="tab-bar-add" onClick={onAdd}>
          <PlusOutlined />
        </div>
      </Tooltip>
    </div>
  );
};

export default TabBar;
