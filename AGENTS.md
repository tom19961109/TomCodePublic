# 共用守則

- 公開原始碼與共用守則。私人作品說明、規劃、設計、對話及設定保存在 Git 工作樹外。
- 對外採用四段版號。發布前執行 npm ci、npm run typecheck、npm test、npm run pack:windows，核對版本與 SHA-256。
- 作品串接時確認使用者授權，僅傳遞必要資料，驗證重送行為及帳號隔離。
- 公開版安裝檔與 SHA-256 發布至 tom19961109/TomCodePublic 的 GitHub Releases，從公開原始碼標籤建置。
