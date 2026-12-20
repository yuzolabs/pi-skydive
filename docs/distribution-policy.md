# 配布方針

この文書は、pi-skydive の配布物の容量上限、依存関係の公開経過日数制限（7 日制限）、固定バージョンの管理、脆弱性更新手順、およびロールバック方針を定める。

## 容量上限

- 単一の配布パッケージ（npm パッケージ）は **500 MiB 以下**とする。
- 配布物全体は **2 GiB 以下**とする。
- `bun run verify:release-policy` が、`package.json` の `files` に含まれるファイルとパッケージマニフェストのサイズを合計して検査する。

## 7 日制限

- `bunfig.toml` の `minimumReleaseAge = 604800`（7 日）と `.github/dependabot.yml` の `cooldown.default-days: 7` により、公開から 7 日未満の依存バージョンを導入しない。
- `verify:release-policy` が `minimumReleaseAge` の設定値を検査する。

## 固定版

- `package.json` の通常 `dependencies` は `0.1.0` のような完全固定バージョンで記載し、範囲指定（`^` や `~` など）を使わない。
- `verify:release-policy` が範囲指定の有無を検査する。

## 脆弱性更新手順

1. Dependabot が毎週 `bun`、`uv`、`github-actions`、`pre-commit`、`cargo` の更新 PR を作成する。
2. 更新は 7 日の cooldown を待って取り込む。
3. セキュリティスキャナの版を変えるときは、`.pre-commit-config.yaml` と `.github/workflows/security-scan.yml` を同時に更新する。
4. ワークフローの Action を変更したら、`gh actions-lock` を実行して `.github/workflows/` をまとめてコミットする。
5. 配布資産を更新したらマニフェストを再署名し、依存資産のパッケージを先に公開してから親パッケージと Git タグを公開する。

## ロールバック

問題のある版が判明した場合は、親パッケージと Git タグの参照を直前の固定版に戻し、依存資産は先行公開済みの固定版を使う。

## 検証コマンド

```sh
bun run verify:release-policy
```

`verify:release-policy` は、上記の容量上限・7 日制限・固定版の検査に加え、本文書に以下の語が含まれていることも確認する。

- `7 日`
- `500 MiB`
- `2 GiB`
- `Dependabot`
