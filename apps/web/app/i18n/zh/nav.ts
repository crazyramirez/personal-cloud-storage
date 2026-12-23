import type { Translation } from '~/utils/i18n';
import type source from '../nav';

export default {
  mainNav: '主导航',
  version: '版本 {v}',
  tabNav: '导航',
  remote: '通过 Tailscale',
  local: '局域网',
  dashboard: '概览',
  files: '文件',
  trash: '回收站',
  activity: '活动',
  settings: '设置',
  lightTheme: '切换到浅色主题',
  darkTheme: '切换到深色主题',
  signOut: '退出登录',
  signOutBusyTitle: '退出并放弃上传？',
  signOutBusyMessage: '还有 {n} 个上传未完成。如果现在退出，它们将被放弃。',
  signOutFailed: '无法退出登录：服务器没有响应。此设备上仍处于登录状态。',
  tagline: '你的云，存在你自己的磁盘上',
} satisfies Translation<typeof source>;
