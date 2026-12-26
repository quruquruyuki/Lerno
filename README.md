# 勉強ノート（study）

資格試験の勉強を「ブック」ごとにまとめるアプリ。Notion風のデザイン。

- 目次の写真 → AIが学習単位に分けてカリキュラム化、1日の目安時間から予定日を自動で割り振り
- 資格の名前と受験日だけでも計画を作れる（AIが出題範囲を学習単位に分ける。関数 `study-plan`、モデルは `study/plan_model`、なければ `toc_model`）
- 毎日の計画表（勉強を始める時刻＝既定 5:30 から、その日にやる単位と時間帯を試験日まで並べる。試験前の復習期間＝既定7日は新しい範囲を入れない）
- 遅れたら組み直し（予定の日までに完了しなかった単位があると、今日から割り振り直したことを知らせる。復習期間に食い込むときは「1日の時間を増やす」「復習期間を短くする」を提案）。`sd_books.start_time` / `review_days` / `plan_snap`
- 進捗（未着手・学習中・完了）、受験日までのペース判定
- ポモドーロタイマー（集中が終わると勉強時間を自動記録）
- カレンダー（勉強した日・時間をブックごとに色分け）
- 確認問題（章ごとにAIがオリジナル問題を作成、間隔反復で復習）
- 写真で質問（わからないページを撮るとAIが解説、続けて質問）
- 教科書の取り込み（PDF・ページの写真。スマホはページ画像をファイル置き場 study-pages に預けるだけで、読み取りはサーバーでAIのまとめ処理（バッチ・半額）。5分おきの自動実行 study-ocr-batch が結果を受け取り、全部終わったら章とページの対応づけまで行う。画像は出したらすぐ消す）
- 授業モード（章ごとに単元に分けた説明・確認の1問・先生への質問）と読み上げ（設定で iPhoneの声／AIの声／なし、速さ、声の種類）
- 毎日0:05に前日の勉強をNotionの「勉強ノート」に自動でまとめる
- ポモドーロの通知（集中・休憩が終わるとWeb Pushで知らせる。関数 study-push、表 sd_timers / sd_push_subs、鍵は運動ログと共用の wl_secrets）

構成
- 画面：GitHub Pages（`index.html` / `app.js`）
- データ：Supabase「quruquruyuki's Project」の `sd_books` / `sd_chapters` / `sd_sessions` / `sd_questions` / `sd_explains`（本人の記録だけ読める）
- AI：Edge Function `study`（目次・問題・質問・Notionまとめ）、`study-plan`（資格名と受験日から学習の単位）と `study-lesson`（PDF読み取り・授業・AIの声）。APIキーは Supabase のシークレット `ANTHROPIC_API_KEY`、使えるのは `ALLOWED_EMAIL` のアカウントだけ
- モデル：共通設定 `app_settings` の `study/toc_model`・`quiz_model`・`explain_model`
- 写真・PDFは読み取りにだけ使い、保存しない（PDFはページごとの文字だけを sd_pages に保存）

## 動き
全アプリ共通の動き（https://quruquruyuki.github.io/motion/）を読み込んでいます。ボタンの押し心地、読み込み中の文字、一覧の出方などが自動でつきます。止めたいときは `<html data-motion="off">`。
