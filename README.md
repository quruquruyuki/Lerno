# 勉強ノート（study）

資格試験の勉強を「ブック」ごとにまとめるアプリ。Notion風のデザイン。

- 目次の写真 → AIが学習単位に分けてカリキュラム化、1日の目安時間から予定日を自動で割り振り
- 進捗（未着手・学習中・完了）、受験日までのペース判定
- ポモドーロタイマー（集中が終わると勉強時間を自動記録）
- カレンダー（勉強した日・時間をブックごとに色分け）
- 確認問題（章ごとにAIがオリジナル問題を作成、間隔反復で復習）
- 写真で質問（わからないページを撮るとAIが解説、続けて質問）

構成
- 画面：GitHub Pages（`index.html` / `app.js`）
- データ：Supabase「quruquruyuki's Project」の `sd_books` / `sd_chapters` / `sd_sessions` / `sd_questions` / `sd_explains`（本人の記録だけ読める）
- AI：Edge Function `study`。APIキーは Supabase のシークレット `ANTHROPIC_API_KEY`、使えるのは `ALLOWED_EMAIL` のアカウントだけ
- モデル：共通設定 `app_settings` の `study/toc_model`・`quiz_model`・`explain_model`
- 写真は読み取りにだけ使い、保存しない
