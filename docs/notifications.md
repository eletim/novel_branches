# 続話メール通知 (#7)

## 実装仕様

通知先は、新規投稿時に選択した経路の**直前の話の作者**です。通常の続話、分岐、別案の第2話以降を同じ規則で扱います。第1話、作者自身の続話、既存話の編集・並べ替え・経路からの除外・独立コピー・本編切替は対象外です。作品の最初の作者や分岐の作成者へ一律送信しません。本文はメールに含めず、話のタイトルと `APP_ORIGIN` / `APP_BASE_PATH` に基づく続話のURLを送ります。

通知は既定でオフです。ヘッダーの「通知設定」から、確認済み登録メールを持つ本人だけがオンにできます。メールは本人の設定APIだけに返し、作品/ユーザー公開情報やMCPには追加しません。設定更新は認証・Origin・ユーザー照合を通り、任意のユーザーIDやメールの指定は拒否します。

OIDCは `openid profile email` を要求し、署名検証済みID tokenの `email` と厳密なboolean `email_verified: true` を同期します。未確認・欠落・変更時はオフに戻し、既存の未送信通知をキャンセルします。アカウント照合は引き続きissuer/subで、メールで統合しません。新規インポート用realm JSONにはnovel-web専用のoptional email scopeとemail/email_verifiedのID token mapperを追加しました（MCPクライアントには割り当てず、access tokenへ含めません）。既存realmは起動時インポートで更新されないため、既存運用では管理者がこのscope/mapperを作成しnovel-webへoptionalで割り当てる必要があります。Keycloak側のメール登録・所有確認も運用側で用意してください。状態は次のログインで同期します。既存セッション中のIdP側変更が即時プッシュされる仕組みではありません。

ローカル認証の検証・管理用途は管理CLIを用意しました。管理者が別途本人の所有を確認し、対象DBを明示して実行します（利用者が勝手な宛先を登録できるHTTP APIはありません）。OIDCユーザーはこのCLIで変更できません。

```sh
# 確認済みアドレスを標準入力から渡す。コマンド引数やログへアドレスを残さない。
DB_PATH=/path/to/test.db node scripts/notification-email.mjs set-verified alice
DB_PATH=/path/to/test.db node scripts/notification-email.mjs clear alice
```

新規/変更アドレスは本人による再オンが必要です。不正な入力は以前の登録を保持して失敗します。

## 永続化・重複・失敗対策

追加テーブルは `notification_preferences` と `notification_outbox` です。既存作品・本文・作者・ID・URLを変更しません。新規投稿とoutbox追加は同じSQLiteトランザクション内で行い、章IDのUNIQUE制約でイベント重複を防ぎます。投稿がロールバックされる場合は通知も残りません。メール送信を投稿HTTPリクエスト中に待ちません。

ワーカーは15秒ごとに最大20件を処理します。BEGIN IMMEDIATE内のclaimと60秒leaseで複数ワーカーによる二重取得を防ぎ、再起動後は期限切れleaseを回収します。送信直前にもオン/確認済み/宛先一致/章の存在を確認します。オフやメール変更でキューをキャンセルし、削除済みの話は送信しません。既に通信中/配送済みのメールは取り消せません。

Resend APIへ永続イベントIDを `Idempotency-Key` として渡し、最初の送信時の宛先・件名・本文を保存して再試行でも固定します。応答喪失や送信後クラッシュでも同一キーで回収します。Resendのキー保持期間は24時間なので、初回送信から23時間を超えたものは自動再送せず `failed` とします（[公式仕様](https://resend.com/changelog/idempotency-keys)）。これは配送のexactly-onceを保証する主張ではありません。

通信失敗/timeout、408・409・429・5xxは30秒から指数バックオフ（最大1時間）、計8試行までです。他の4xxは恒久エラーとして停止します。HTTP timeoutは10秒です。API成功はプロバイダー受付を意味し、受信トレイへの到達を保証しません。バウンス/苦情の処理とドメイン配信状況はプロバイダー側で監視します。上流エラー本文・認証情報・宛先をログへ書きません。shutdownは進行中の処理終了を待ってDBを閉じます。

## 本番移行前の残作業（今回未実施）

この変更は本番設定変更・データ移行実行・実メール送信を行っていません。自動テストでは `.test` の宛先とメモリー上の擬似HTTP応答を使い、外部配送はゼロです。実際のResendアカウント、送信ドメイン、DNS/SPF/DKIM、APIキー、ネットワーク疎通・到達性は未確認です。

1. バックアップと復元手順を確認し、検証環境で既存DBの追加移行を検証する。起動時に2テーブルを追加し、既存利用者はオフのままです。メールアドレスを含むDB/バックアップを適切な権限で管理してください。
2. Keycloakに登録済み・確認済みメールとID tokenのemail/email_verified claimを用意し、再ログインと本人のオン操作を検証する。既存未確認メールへ自動送信しません。
3. Resendで送信ドメインを確認し、送信用APIキーを秘密情報として設定する。`MAIL_FROM` は確認済みドメインの単一アドレスです。最初に許可されたテスト受信先だけで配送を確認する。
4. `MAIL_TRANSPORT=resend`, `RESEND_API_KEY`, `MAIL_FROM`, 正しい `APP_ORIGIN` と任意の `APP_BASE_PATH` を設定する。既定は `MAIL_TRANSPORT=disabled` で通信しません。`deploy/compose.public.yaml` は通常内部ネットワークのみなので、Resend利用時は追加mail-netの `MAIL_NETWORK_INTERNAL=false` を明示し、外向きHTTPSを許可する。新しい受信ポートは公開しません。ローカルcomposeは既存ネットワークから外向き通信します。
5. outbox監視・失敗対応・PII保持期間を運用手順へ組み込む。送信済み/キャンセル/失敗した履歴は自動削除しません。運用承認済みの保持期間で管理してください。

監視は管理者のDB接続から宛先を含まない次の集計で可能です。

```sql
SELECT status, COUNT(*) AS count, MIN(created_at) AS oldest_created_at
FROM notification_outbox GROUP BY status;
SELECT id, chapter_id, attempts, last_error, first_attempt
FROM notification_outbox WHERE status='failed';
```

`failed` の自動再投入や手動再送CLIは提供しません。まずプロバイダーの受付履歴をイベントIDで確認し、配送済みかを判定してください。23時間を超えた再送に同一キーの重複排除保証はありません。`first_attempt` や `payload` を書き換えて自動再送する運用は避けてください。送信者の変更も未処理の再試行がない状態で行います。

## 検証

`test/notifications.test.mjs`: 通常/分岐/別案、直前作者、自己/編集除外、atomic rollback、重複、設定変更/削除、永続DB再オープン、lease、同時ワーカー、安定payload/key、再試行上限・23h停止、Resend HTTP payload/status分類。

`test/notification-cli.test.mjs`: ローカル確認済みアドレス登録、無効入力での旧値保持、OIDC変更拒否、解除。

`test/auth.test.mjs`: 署名付きテストIdPでemail scope/claims同期、確認取り消し、変更、公開情報への非公開、自己専用API、未認証/Origin不正/ユーザーID・メール注入拒否。
