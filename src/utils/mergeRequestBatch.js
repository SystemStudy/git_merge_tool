/**
 * 合并请求批量通过：解析文本中的 GitLab 合并请求地址、判断合并状态。
 */

// 匹配 https://host/group/project/-/merge_requests/123（允许链接后紧跟标点或换行）
const MR_URL_RE = /https?:\/\/[^\s"'<>]+?\/-\/merge_requests\/(\d+)/gi;

/**
 * 从任意文本中提取所有合并请求地址（按 origin + 项目路径 + iid 去重）。
 * @param {string} text 用户粘贴的合并信息
 * @returns {Array<{ url: string, origin: string, projectPath: string, iid: string }>}
 */
export const parseMergeRequestUrls = (text) => {
  if (!text) return [];
  const targets = [];
  const seen = new Set();
  const re = new RegExp(MR_URL_RE.source, 'gi');
  let match;
  while ((match = re.exec(text)) !== null) {
    const url = match[0];
    try {
      const parsed = new URL(url);
      const marker = '/-/merge_requests/';
      const markerIndex = parsed.pathname.indexOf(marker);
      if (markerIndex <= 0) continue;
      const projectPath = decodeURIComponent(parsed.pathname.slice(1, markerIndex)).replace(/\/+$/, '');
      if (!projectPath) continue;
      const iid = match[1];
      const key = `${parsed.origin}|${projectPath}|${iid}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({
        url: `${parsed.origin}/${projectPath}/-/merge_requests/${iid}`,
        origin: parsed.origin,
        projectPath,
        iid,
      });
    } catch (error) {
      // 非法 URL 直接跳过，不影响其它链接
    }
  }
  return targets;
};

// GitLab 不可合并状态的中文说明（detailed_merge_status / merge_status 共用）
const BLOCKED_STATUS_TEXT = {
  conflict: '存在合并冲突',
  cannot_be_merged: '存在合并冲突',
  cannot_be_merged_recheck: '存在合并冲突（等待重新检查）',
  discussions_not_resolved: '有未解决的讨论',
  ci_still_running: '流水线仍在运行',
  ci_must_pass: '需要流水线通过',
  not_approved: '还需要审批',
  draft_status: '合并请求仍处于草稿状态',
  not_open: '合并请求不是打开状态',
  requested_changes: '存在请求的修改',
  policies_denied: '被合并策略拒绝',
  external_status_checks: '外部状态检查未通过',
  status_checks_must_pass: '需要状态检查通过',
  title_regex: '标题不符合规则',
  merge_time: '未到允许合并的时间',
  broken_status: '合并状态异常',
  unchecked: '合并请求状态检查中',
  checking: '合并请求状态检查中',
};

// 视为“仍在识别/检查中”的状态：继续等待后重试
const CHECKING_STATUS = new Set(['checking', 'unchecked']);

/**
 * 判断合并请求当前能否合并。
 * 优先使用 GitLab 15.6+ 的 detailed_merge_status，旧实例回落到 merge_status。
 * @returns {{ status: 'ready'|'checking'|'blocked', reason?: string }}
 */
export const getMergeableState = (mergeRequest) => {
  if (!mergeRequest) return { status: 'blocked', reason: '合并请求信息为空' };
  if (mergeRequest.state && mergeRequest.state !== 'opened') {
    return { status: 'blocked', reason: `合并请求状态为 ${mergeRequest.state}` };
  }

  const detailed = mergeRequest.detailed_merge_status;
  const legacy = mergeRequest.merge_status;
  const status = detailed || legacy;

  if (status === 'mergeable' || status === 'can_be_merged') {
    return { status: 'ready' };
  }
  if (CHECKING_STATUS.has(status)) {
    return { status: 'checking' };
  }
  return { status: 'blocked', reason: BLOCKED_STATUS_TEXT[status] || `合并状态：${status || '未知'}` };
};

/**
 * 合并失败时是否值得继续等待重试。
 * 405 Method Not Allowed 表示 GitLab 认为当前不可合并（常见的“仍在检查/状态未刷新”），
 * 请求级网络异常也属于可重试；其余（409 冲突、406 条件不满足等）直接失败。
 */
export const isRetryableMergeError = (result) => {
  if (!result) return true;
  if (!result.success) {
    if (result.status === 405) return true;
    // 没有 status 说明请求未拿到响应（超时 / 网络错误）
    if (!result.status) return true;
  }
  return false;
};
