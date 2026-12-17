# 办事流程台账 PWA

React、TypeScript 和 Vite 制作的 PWA，静态页面部署在 GitHub Pages。事项 JSON 与附件由浏览器通过 `ali-oss` 直接读写阿里云 OSS，不需要 Express API。每次打开应用时，先从 OSS 读取 `casework/data/cases.json`；保存事项后立即上传 JSON，附件上传和删除也直接写入 OSS。

## GitHub Pages 部署

1. 在 GitHub 仓库 **Settings → Secrets and variables → Actions** 配置：
   - Repository secrets：`VITE_OSS_AK`、`VITE_OSS_SK`
   - Repository variables：`VITE_OSS_BUCKET`、`VITE_OSS_REGION`、`VITE_OSS_PREFIX`（可选，默认 `casework`）
2. 在 **Settings → Pages** 将 **Build and deployment → Source** 设为 **GitHub Actions**。
3. 推送到 `main`，`.github/workflows/deploy.yml` 会自动构建并发布 Pages。也可在 **Actions** 页面手动运行部署工作流。

杭州地域填 `oss-cn-hangzhou`。Bucket 名称与地域应和阿里云控制台一致。

## 本地运行

需要 Node.js 20 或更高版本。复制 `.env.example` 为 `.env` 并填入上述 OSS 参数，然后运行：

```powershell
npm install
npm run dev
npm test
npm run build
```

开发时访问 Vite 显示的本地地址。Bucket 的 CORS 规则需允许该地址以及已发布的 Pages Origin。

## OSS 配置

应用使用以下对象路径：

- 业务数据：`<VITE_OSS_PREFIX>/data/cases.json`
- 新上传的事项附件和文件库文件：`<VITE_OSS_PREFIX>/attachments/content/<SHA-256>`
- 既有附件仍使用原对象路径；可正常读取和删除。

Bucket CORS 至少允许 Pages 的 Origin 和 `GET`、`PUT`、`POST`、`DELETE` 方法；允许 `Authorization`、`Content-Type`、`Cache-Control`、`Content-Disposition` 和 `x-oss-*` 请求头，并暴露 `ETag` 响应头。5 MiB 及以上的附件使用分片上传。CORS 仅处理浏览器跨域访问；OSS 授权策略还需允许对上述对象执行读取、写入和删除。

旧版服务端使用的默认 JSON 与附件路径兼容，部署后可直接从已有 `casework/data/cases.json` 加载。若数据对象不存在，应用会创建初始 JSON。应用不会把业务 JSON 缓存在浏览器中作为启动数据；打开失败时会显示错误，不会用空数据覆盖 OSS。

## 使用限制

- Pages 是静态站点，没有服务端登录。登录界面已移除；打开站点的人都能使用应用。
- 流程校验在浏览器中执行，不是服务端强制规则。审计记录保存在同一个 JSON 对象中，不是防篡改审计系统。
- 多个浏览器同时编辑时，后保存的整份 JSON 可能覆盖先保存的更改；目前不提供并发合并。
- 事项列表的批量删除不再设 500 条数量上限。
- Excel 批量导入不限制事项条数，页面分批保存；新建或导入事项遇到数据库或本次导入中的同名名称时，会逐条询问操作者是否仍要新增。
- 采购办理路径包括直接委托、询价比价、公开招标、反向竞价和协议采购；五种模式的步骤、提示及先后顺序均可在采购模式步骤设置中调整。新增协议采购步骤为可编辑示例，请按本单位制度核对配置。
- 文件库页面支持上传、修改文件名称和说明、删除及在线打开；全域搜索可检索文件库名称、说明和纯文本内容。事项附件与文件库按 SHA-256 校验实际文件内容；相同内容复用同一 OSS 对象，文件库不重复新增相同内容，删除时仅在没有其他引用后清理对象。
- “在线笔记”每日清单改为每天自动生成的一份 Quill 富文本文档，文档自动分为上方待办区域和下方笔记区域，笔记和待办都直接在正文里编辑并自动保存。选中文字右键可“加为临时待办”（默认当天到期），该段文字会高亮标记为待办；再次右键可标记完成或恢复。未完成的待办在新的日期自动生成对应文档时，会连同原文片段和顺延来源一起写入新文档。待办前有勾选框，点击即可标记完成或恢复；待办文字可点击打开修改页面。待办支持每天、每周、每月重复。全域搜索覆盖事项、附件文本、所有每日文档正文、待办和全部 AI 聊天记录，可按日期检索并直接打开对应文档或聊天消息；文件库中的图片可调用已配置的 AI 服务识别文字并纳入搜索。内置 AI 助手以长期办公助手方式工作：会读取全部事项、步骤、附件信息、每日文档、待办、文件库、操作审计和全部聊天历史，综合给出分析与建议，并支持创建待办、写笔记或发起搜索；完整聊天记录保存在 OSS 数据对象中，可跨设备查看，也可在面板中清空。所有数据保存在同一 OSS 业务 JSON 中，可由连接到该数据空间的设备访问。应用不提供独立权限或私密空间，请勿记录不适合共享的敏感信息。
- 附件支持常见栅格、矢量、相机 RAW 等图片格式，以及 Office、OpenDocument、WPS、iWork、PDF、常见文档及压缩归档格式，单个文件上限 100 MiB；采购模式中的每个办理子步骤也可单独上传和管理相关附件。附件名称可在线预览 PDF、纯文本/CSV/Markdown 等文本及浏览器支持的 JPEG、PNG、GIF、WebP、BMP、AVIF、SVG、ICO 等图片；TIFF、HEIC、相机 RAW 等格式需下载后使用兼容软件查看。AI 文本解读支持 PDF、纯文本、常见新旧版 Word/Excel/PowerPoint 文档及 OpenDocument 文档；扫描版 PDF 暂不支持 OCR。删除事项时，只清理不再被其他事项或文件库引用的 OSS 附件；删除附件时，若仍被其他事项或文件库引用则会拒绝删除。
- 事项详情可生成含完整流程记录和附件目录的送审清单预览，并使用浏览器打印或保存为 PDF；送审前仍需与原始凭证和附件核对。已完成的采购子步骤可退回修改，原办理记录和附件保留，必要时后续主流程会重新开放。
- 事项详情可对该事项全部附件进行综合 AI 解读，结果保存在 OSS 事项数据中，并可隐藏或显示；生成前会要求确认将附件文本发送到已配置的 AI 服务商。临时待办弹窗可一键打印全部未完成待办，按截止日期排序。
- 可在页面的“AI 设置”中选择阿里云百炼或腾讯混元，填写服务商 API Key 和模型名称。设置会保存到 OSS 的 `casework/data/cases.json`，其他设备打开应用时会自动读取，无需逐台重复配置；无需在 GitHub Secrets 中设置 AI Key。解读前会要求确认，应用从 OSS 读取附件，在本机提取文本后直接发送给所选服务商，并将分析结果保存到 OSS 事项数据中。请确认材料获准发送；服务商跨域或网络限制可能导致浏览器请求失败。
- AI API Key 与事项数据保存在同一个 OSS JSON 中。任何能够通过当前应用读取该 OSS 对象的人都能读取 AI 配置；更改 AI 设置后，各设备重新加载页面即可获取新配置。
- PDF 文本提取最多读取前 100 页和 24,000 个字符；扫描版 PDF 暂不支持 OCR。AI 分析仅供辅助整理，需由工作人员核验原始材料和事实。
- Service Worker 只缓存 Pages 的静态应用资源，不缓存 OSS 数据或附件。离线时不能编辑或同步。

## GitHub Actions 密钥说明

工作流使用 `VITE_OSS_AK` 和 `VITE_OSS_SK` 构建前端，和 `gzlh` 项目采用相同的浏览器直连 OSS 模式。Vite 会把 `VITE_*` 值编译进公开的前端文件；GitHub Secrets 只是在构建日志中隐藏输入值，并不会隐藏已部署网页里的凭据。不要在仓库中提交真实 `.env` 或 OSS 密钥。请按需决定是否接受这种部署方式，并避免使用主账号或不必要的高权限凭据。
