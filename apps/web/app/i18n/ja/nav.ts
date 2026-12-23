import type { Translation } from '~/utils/i18n';
import type source from '../nav';

export default {
  mainNav: 'メインナビゲーション',
  version: 'バージョン {v}',
  tabNav: 'ナビゲーション',
  remote: 'Tailscale 経由',
  local: 'ローカルネットワーク',
  dashboard: 'ダッシュボード',
  files: 'ファイル',
  trash: 'ゴミ箱',
  activity: 'アクティビティ',
  settings: '設定',
  lightTheme: 'ライトテーマに切り替え',
  darkTheme: 'ダークテーマに切り替え',
  signOut: 'サインアウト',
  signOutBusyTitle: 'サインアウトしてアップロードを破棄しますか？',
  signOutBusyMessage: '未完了のアップロードが {n} 件あります。今サインアウトすると破棄されます。',
  signOutFailed: 'サインアウトできませんでした。サーバーが応答しません。この端末ではまだサインインしたままです。',
  tagline: 'あなたのディスクに、あなたのクラウドを',
} satisfies Translation<typeof source>;
