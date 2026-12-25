# GPTMulti 操作手順

GPTMulti は日本システム開発株式会社が開発した独立したツールです。Orca および OpenAI の公式機能やサポート対象の連携を示すものではありません。

## 1. 対応状況と準備

| 区分 | 内容 |
|---|---|
| 既存の実機検証 | Windows 11 Pro、Orca 1.4.320、Codex CLI 0.180.0、デスクトップ内の Codex 0.180.0-alpha.5、codex-app-tools 26.1218.42203、Node.js 24.18.1、ChatGPT Business |
| 確認した操作 | 一覧、タイトル検索、本文の取得、検証用チャットへの1回の送信と回答取得。Orca 標準 Chat では名前検索と保存済み要求からの回答表示を確認 |
| 未検証 | 別の PC、他のバージョンや契約プラン、macOS、Linux、WSL、リモート実行。Windows 固有の実行ファイルとプロセス検出を使用 |

配布物だけで実行できる模擬試験と、アカウントを使う実機操作を分ける。まず、プロジェクトのルートを PowerShell で開き、次のコマンドを実行する。追加の npm パッケージは不要。

```powershell
node --version
node --test tests/gptmulti.test.mjs
node tools/check-release.mjs
```

後続の手順には、Orca の Codex Chat と、同じ PC・同じアカウント・同じワークスペースの ChatGPT デスクトップが必要。Codex CLI とデスクトップで同じ Codex ホームを使う。`codex queue --help` が利用でき、中継スレッドで `codex_app` の一覧・読み取り・送信機能を使えることを確認する。外部から認証情報を渡したり、名前付きパイプを設定したりする必要はない。

## 2. 初回設定

Orcaで使うプロジェクトを選び、新しいCodex Chatに次のように入力する。

> GPTMultiの初期設定を始めて。中継は候補一覧から選びたい。

未設定ならデスクトップ版Codexの中継候補が最大8件表示される。番号を選び、次に通常のChatGPTの対象会話URLを伝える。必要な場合だけ所属先を答え、内容を確認して保存する。中継のIDを手入力する必要はない。ChatGPTの一覧検索だけを希望する場合は最初に「ChatGPTは全体の一覧検索専用にして」と添える。詳しくは[一覧から選んで始める](.agents/skills/gptmulti/GUIDE.md#一覧から選んで始める)を参照。

既存の会話を読む依頼が最初の場合も、未設定なら質問から始まる。ルートのテスト・公開検査はリポジトリ全体を取得した場合のみ使える。

### 手動設定を選ぶ場合

1. 通常の ChatGPT に、業務データを含まない検証用の既存チャットを用意する。`GPTMulti Test Chat` は架空の例。任意の名前を使用でき、改名は不要。最初の会話は完了させる。
2. ChatGPT デスクトップで、検証専用の Codex スレッドを用意し、最初の会話が完了した状態で開いておく。同じスレッドを Orca や CLI で再開しない。
3. チャットのリンクに含まれる会話 UUID と、Codex スレッドのリンクに含まれる中継 UUID を区別する。共有リンクの作成は不要。ID が分からない場合は下の「一覧から探す」を参照。
4. 次の例はプロジェクトに属していない検証用チャットの場合。山括弧部分を手元の値に置き換える。プロジェクト内のチャットなら `none` をそのプロジェクト ID に置き換える。

```powershell
$g = '.agents/skills/gptmulti/scripts/cli.mjs'
$exe = (Get-Command codex.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$exe
```

表示されたパスが信頼できる Codex CLI であることを確認する。PATH にない場合は `$exe` にインストール先の `codex.exe` の絶対パスを設定する。

```powershell
node $g init --profile test --relay '<中継UUID>' --project none --only '<会話UUID>' --exe $exe --timeout 120
node $g status --profile test
```

- `init` は設定を作成し、中継の状態を参照する。キューには投入しない。設定は配布しない。既存の設定はそのまま利用できるため、再初期化は不要。
- `--home` に Codex ホームの絶対パスを指定できる。省略時は `CODEX_HOME`、次にユーザーホームの `.codex` を参照する。`--exe` の省略時はローカルアプリケーションデータ内の既定候補を確認する。設定は初期化時に保存される。
- `test` では `--only` が必須。`--only` は対象チャットの選択を制限する。プロジェクト一覧と、ツール内部で検索する一覧の範囲はこれより広い場合がある。
- PowerShell を開き直したら `$g` と必要に応じて `$exe` を再設定する。プロファイル名は英小文字で始まる英小文字・数字・ハイフンの1〜40文字。

### 一覧から探す

プロジェクト ID や会話 UUID を確認する場合、一覧検索だけに使う**別の専用中継**を用意し、次の例を使う。`all` は全体のメタデータ検索専用で、本文の読み取り・送信はできない。中継 UUID 自体はデスクトップで確認する。

```powershell
node $g init --profile catalog --relay '<一覧用中継UUID>' --project all --exe $exe
node $g status --profile catalog
node $g projects --profile catalog
node $g resolve --profile catalog --title 'GPTMulti Test Chat'
```

`projects`、`chats`、`resolve`、`read` はすべて中継に読み取りを依頼する。通常の ChatGPT の会話に新しい発言は送らないが、サービスへの通信、履歴の記録、モデル利用は発生する。結果が重複した場合はプロジェクトと ID を確認する。

## 3. Orca 標準 Chat で使う

プロジェクトのルートを Orca で開き、Codex の Chat を選ぶ。入力欄の `/` から `gptmulti` を検索できる。自然文からは `AGENTS.md` が手順を案内する。古いタブで検出されない場合はプロジェクト内で新しい Chat を開く。

> test の中継状態と未処理件数を確認してください。
>
> test で「GPTMulti Test Chat」の最新の会話を1往復だけ表示してください。送信しないでください。
>
> test で直近の送信済み要求の回答原文と回答ターン ID を表示してください。再送は不要です。

「進捗を確認」は読み取りとして扱う。新しい質問を送るときは、プロファイル、宛先、本文と送信の許可を明記する。同名候補が複数ある場合は ID で指定する。中継で許可を確認できない場合は停止する。

## 4. プロジェクト別の設定と操作

案件ごとに異なる専用の中継スレッドを使用する。一つの中継を複数の設定に登録できない。以下はプロジェクト内の会話を扱う例。

```powershell
node $g init --profile work-a --relay '<専用中継UUID>' --project '<プロジェクトID>' --exe $exe
node $g status --profile work-a
node $g chats --profile work-a
node $g resolve --profile work-a --title '正確なチャット名'
node $g read --profile work-a --chat '<確認したUUID>' --turns 2
```

- `--project none` はプロジェクト未所属。`--project all` は横断検索・一覧専用で本文取得と送信は不可。`--only '<UUID>'` で特定のチャットにさらに限定できる。設定は `.gptmulti/<名前>.json` に作成される。既存設定は上書きしない。
- `projects` はChatGPT側のプロジェクトのみ。`chats` は履歴を1ページ最大50件ずつ取得。続きは同じプロファイルで `chats --cursor '<nextCursor>'` 。未所属のみを抽出すると空ページでも続きがあり得る。`resolve` は最大30ページまで検索し、全件確認できなければ一意と判定しない。アーカイブ済みは対象外。
- `read` は最新から1〜10ターンのテキスト。添付やツール出力は取得しない。1項目20,000文字まで。省略された回答は送信成功の結果として返さない。
- 明示的に送信する場合だけ `node $g send --profile work-a --chat '<確認したUUID>' --title '正確なチャット名' --approved --text '本人が指定した文面'` 。複数行はUTF-8標準入力を `--stdin` で受け取れる。改行はLFに統一し、標準入力の末尾改行は1つ取り除く。空文、6,000文字超、コマンド長上限超は拒否する。本文はWindowsのプロセス引数やCodexの履歴に残り得る。機密鍵や認証情報を入れない。
- `--approved` は依頼者本人による許可を前提とするフラグで、本人確認機能は持たない。
- `--timeout` は秒単位（1〜1,800、既定120）。永続的に変更するならローカル設定の `timeout` を変更する。`--id` で呼び出し側のUUIDも指定可能。同じIDの再投入は拒否する。`--no-wait` はキュー登録後にIDを返す。

### 実行中の仕事と左ペイン

「GPTMultiで実行中の仕事を表示して、左ペインに追加したい」と依頼します。 `sidebar` は設定範囲の一覧だけを取得します。 `catalog` のまま利用でき、本文の取得・送信権限は不要です。固定の画面と追加機能、未所属チャットの扱い、専用のローカルGitプロジェクトの保存場所は [Skill同梱ガイド](.agents/skills/gptmulti/GUIDE.md#左ペインに追加) を参照してください。設定前の見本は `node .agents/skills/gptmulti/scripts/panel.mjs --sample --lang ja` で表示用ファイルを作成できます。

### GPTMultiをクリーンにする

「GPTMultiのクリーン対象を見せて」と依頼すると、現在のプロジェクトで設定と退避分、左ペイン用の登録候補を確認できます。変更はプレビューを承認した1件に限ります。初期設定をやり直す場合は設定を退避します。左ペインを整理する場合は専用プロジェクトと配下の全作業場所を非表示にします。作業ファイルや会話、要求履歴、Skillは残ります。[復元と再表示の手順](.agents/skills/gptmulti/GUIDE.md#クリーンと復元)も参照してください。

## 5. 途中で止まったら

```powershell
node $g status
node $g history
node $g result --id '<要求UUID>'
node $g wait --id '<同じ要求UUID>' --timeout 120
```

別設定なら各行に `--profile work-a` などを付ける。`result` はその時点での照合、`wait` は同じローカル記録の追跡。どちらもChatGPTへの送信とキュー登録を行わない。

| 表示 | 判断と対処 |
|---|---|
| `desktop=true`、`last=idle` | Windowsのプロセスと直近の処理終了を確認。`listener=unknown` は開いているか、キューを監視中か判定できないことを示す。 |
| `CODEX_DB_UNAVAILABLE` | この環境ではサンドボックスでDBの読み取りが拒否される場合がある。まず正規の権限承認で `status` を確認する。`stage=before_reservation` は今回の処理が台帳への予約前に停止した印。履歴にないことを確認し、同じ `--id` で正規の権限を使う。既存IDは `result` または `wait` で確認する。権限を変えても直らなければバージョンとホームを確認。 |
| `QUEUE_NOT_EMPTY`、`PENDING_REQUEST` | 先行するキューまたは台帳上の未確定要求がある。既存IDを追跡する。中継を開くと以前の要求も実行され得る。未承認の要求が疑われるときは先に内容を確認する。 |
| `queue=accepted`、`state=pending` | キュー登録済み。デスクトップでの実行開始は未確認。 |
| `proof.send=accepted` | 送信ツールが指定の宛先を受け付けた。到着確認は別段階。 |
| `proof.arrival=confirmed` | 新しいターンと送信文が一致した。`state=completed` のときに限り回答を採用する。 |
| `timeout`、`uncertain`、`reserved` | 取消や失敗の確定ではない。`history` でIDを調べて `wait` 。受信が遅れている間に新規投入しない。 |
| `DUPLICATE_ID`、`DUPLICATE_SEND` | 返った既存IDを `result` で確認。同一の宛先・文面の再送は、本人が別の依頼として再度明示した場合に限り `--repeat-of '<直近の要求UUID>'` を追加。 |
| `TOOL_MISMATCH`、`MISSING_EVIDENCE`、`CONCURRENT_TURN` など | 記録不足や別の操作との競合。送信済みの可能性がある。該当チャットを本人が確認し、再送せずに対処する。 |

`timeout` は手元の待ち時間。送信前に期限を過ぎている場合は中継コードが送信を中止する。既に受理された送信やキューに対する取り消し効果はない。送信後の確認は最大24回、間隔4秒と各ツールの所要時間。途中で端末を閉じても再投入しない。

**手動復旧**　中継が終了しても記録形式の変更や異常終了で照合できない場合、本人がデスクトップのキュー、中継、対象チャットを確認し、未処理も実行中もないと判断したときだけ `node $g review --id '<要求UUID>' --checked` でGPTMultiの保留を解除できる。作成から120秒以上経過・キュー0件・最終状態idleが条件。これは成否を認定せず `reviewed` と記録する。Codexのキューを削除しない。

## 6. 仕組みと保管範囲

- `SKILL.md` が操作を選び、`cli.mjs` が対象と引数を検証する。`local.mjs` がローカルで同一中継の同時投入を排除する。`protocol.mjs` が中継への指示を生成し、実行記録のツール名・引数と結果を同じ手順で照合する。中継の自然文による自己申告だけでは成功としない。
- 送信前の最新ID、送信ツールの宛先、送信直後の新しいIDとその直前のID、同一ターン内のユーザー文と完了回答を検証する。中継が別のツールを呼んだ場合や2回送信された記録は成功扱いしない。中継での実行はモデルに依存するため、ツール自体の厳密な一回配送や同時に別経路から行われる操作までは保証できない。
- `.gptmulti/ledger.sqlite` に要求ID・時刻・操作・指紋・履歴の読み取り開始位置・確認段階・ターンID・エラーコードを保存する。本文、回答原文、チャット名、ツール出力は台帳に保存しない。回答の再表示には元の中継履歴が必要。`.gptmulti/` はGit対象外。設定と台帳は共有・公開しない。
- 管理DBは読取専用で照会する。`relays` では中継候補のID、表示名と更新日時を最大8件取得する。通常の状態確認では指定中継の情報とキュー件数を調べる。履歴はその中継の末尾と当該要求の投入時点以降を参照する。元の履歴に残る本文や一覧、同じアカウント内の権限と記憶には注意。プロファイルは宛先の絞り込みであり、サービス側の権限分離を提供しない。
- 公式資料では [Codex CLIのqueue](https://learn.chatgpt.com/docs/cli/reference#codex-queue)、[プロジェクト内のSkill配置](https://learn.chatgpt.com/docs/build-skills)、[Orca標準Chatのスキル選択](https://orca.dev/docs/agents/native-chat) を参照。`--resume` は再開できなくても成功終了し得るため使わない。
- `codex_app` の実行環境・ツール出力、`state_5.sqlite`、`queue_1.sqlite`、JSONLのイベント名やスキーマ、プロセス名、外部キューを監視する条件は実機の版に依存する。自動起動、複数同時送信、使用量計測は初版の対象外。更新時は `node --test tests/gptmulti.test.mjs` と検証用の読み取りで確認する。
