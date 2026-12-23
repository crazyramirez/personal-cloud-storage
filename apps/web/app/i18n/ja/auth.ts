import type { Translation } from '~/utils/i18n';
import type source from '../auth';

export default {
  pageTitle: 'サインイン · Personal Cloud',
  title: 'サインイン',
  subtitle: 'あなたのパーソナルクラウドにアクセスします。',
  withPasskey: 'パスキーでサインイン',
  passkeyHint: 'Face ID、Touch ID、Windows Hello、またはスマートフォンの指紋認証。',
  orPassword: 'またはパスワードを使用',
  username: 'ユーザー名',
  password: 'パスワード',
  checking: '確認中…',
  submit: 'サインイン',
  passkeyUnsupportedBefore: 'Face ID や Windows Hello でサインインするには、証明書をインストールした状態で ',
  passkeyUnsupportedAfter: ' を開いてください（IP アドレスではありません）。',
  loginFailed: 'サインインできませんでした',
  connectingTitle: 'クラウドに接続しています…',
  connectingLocal: 'サーバーが応答しません。電源が入っていること、この端末が同じネットワークにあることを確認してください。外出先では Tailscale を開いてください。自動的に再試行します。',
  connectingRemote: 'サーバーが応答しません。この端末で Tailscale が接続されていること、サーバーの電源が入っていることを確認してください。自動的に再試行します。',
  thisDevice: 'このデバイス',
  cancelled: '操作がキャンセルされました',
  passkeyTimeout: 'キャンセルされたか、タイムアウトしました。もう一度お試しください。',
  passkeyExists: 'このデバイスには、すでにあなたのアカウントのパスキーが登録されています。',
  passkeyInsecure: 'このブラウザでは、ここでパスキーを使用できません。証明書をインストールし、HTTPS で .local 名を使ってアプリを開いてください。',
  passkeyFailed: '完了できませんでした',
} satisfies Translation<typeof source>;
