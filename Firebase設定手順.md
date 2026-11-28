# Firebase の設定手順(2人で記録を共有するため)

パソコンの Chrome で行います。ログインする Google アカウントは、あなたのものにします。
画面は英語のことがあるので、英語の言葉には日本語の意味を付けています。

## 1. プロジェクトを作る

1. https://console.firebase.google.com を開き、Google アカウントでログインする
2. 「プロジェクトを作成」(Create a project)を押す
3. 名前は `cat-feeding` にする(使われていたら、出てきた候補でよい)
4. 「Google アナリティクス」(Google Analytics)は **オフ** にして、作成する
5. 利用規約への同意が出たら、内容を見て、あなたが同意する

## 2. Google ログインを使えるようにする

1. 左のメニューの「構築」(Build)→「Authentication」(認証)→「始める」(Get started)
2. 「ログイン方法」(Sign-in method)の一覧で「Google」を選び、「有効にする」(Enable)をオンにする
3. 「サポートメール」(Support email)に、あなたの Gmail を選んで「保存」(Save)
4. 同じ Authentication の「設定」(Settings)タブ →「承認済みドメイン」(Authorized domains)→「ドメインを追加」(Add domain)
   で `daix-lab.github.io` を足す

## 3. 記録の置き場所(Firestore)を作る

1. 左のメニューの「構築」(Build)→「Firestore Database」→「データベースを作成」(Create database)
2. 場所(Location)は `asia-northeast1 (Tokyo)`(東京)を選ぶ
3. 「本番環境モード」(production mode)を選んで作成する
4. 上の「ルール」(Rules)タブを開き、中身を全部消して、下の文を貼る。
   `あなたのGmail` と `奥さまのGmail` の2か所を、実際のメールアドレスに書き換えて「公開」(Publish)を押す

```
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function ok() {
      return request.auth != null
        && request.auth.token.email_verified == true
        && request.auth.token.email in ['あなたのGmail', '奥さまのGmail'];
    }
    match /months/{m} { allow read, write: if ok(); }
    match /config/{c} { allow read, write: if ok(); }
  }
}
```

- このルールで、2人の Google アカウント以外は、記録を読むことも書くこともできなくなります
- メールアドレスは Firebase の画面の中だけに書きます。アプリのファイル(公開)には入りません

## 4. アプリの「つなぎ先の情報」を取り出す

1. 左上の歯車 →「プロジェクトの設定」(Project settings)
2. 下の「マイアプリ」(Your apps)で `</>`(ウェブ)のマークを押す
3. 名前は `cat-feeding`。「Firebase Hosting も設定する」は **チェックしない**。「アプリを登録」(Register app)
4. `const firebaseConfig = { ... };` という部分が出るので、その `{` から `}` までをコピーして、チャットに貼る

- この情報(apiKey など)は「どのプロジェクトにつなぐか」を示す名札のようなもので、パスワードではありません。
  アプリの公開ファイルに入れるのが Firebase の普通の使い方で、守りは 3. のルールで行います
