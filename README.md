# dsh-lora-panel

**简体中文** | [English](README.en.md)

给 DeepSeek Harness 左侧栏用的只读 LoRA 面板。

本地攒到几十支 LoRA 之后，麻烦的不是出图，是记不住哪个文件是哪个：文件名长成
`nai2_v1_step2000.safetensors` 这样，触发词在另一份笔记里，建议权重又在第三个地方。这个插件把它们
摆在一屏上，按底座分组，并把出图脚本吃得下的那串字符做成一次点击。

```
┌──────────────┐┌──────────────┐  ← Civitai 样图，点开看大图
│   sample 1   ││   sample 2   │
└──────────────┘└──────────────┘
NijiReol | Semi-realistic Niji Style [Anima/Krea2/MOSS/NAI/Z-Image]   ← civitai_title，原样输出
版本      MOSS v1.0
别名      niji
文件名    nijireol-lora2k-nb22-comfy.safetensors
类型      style
触发词    nijireol
权重      0.5                                    点文字区 → 复制「文件名:0.5」
```

## 它做什么

- 把一个 JSON 文件的每条记录画成一张卡，按底座分组。
- 卡面第一行是 Civitai 页面标题（原样输出，方括号后缀不裁剪），其下依次是版本、别名、文件名、
  类型、触发词、建议权重。
- 点击卡片复制 `文件名:权重`，例如 `BunnySlop_MOSS.safetensors:0.6`——多数 ComfyUI 脚本的
  `--lora` 参数直接吃这个格式。
- **Civitai 样图**：台账里记了 `civitai_version_id` 的条目，卡片顶部显示该版本的样图缩略图，
  点开看大图，←/→ 翻页、Esc 关闭，底部还能直接跳到 Civitai 页面。详见
  [Civitai 样图](#civitai-样图)。
- 权重未知的条目标「权重待填」，点击只提示、不复制，不会替你编一个数字。
- `loader` 为 `LoraLoader` 的条目带「需串联 CLIP」徽标：这类权重含文本编码器张量，图里要把 CLIP
  和 MODEL 一起串。
- **每次打开都重新读台账**，不缓存台账内容，不给你看过期的数据。
- 只读台账。唯一的写盘是样图缓存，见权限一节。

## 要求

- DeepSeek Harness `^0.2.3-alpha.2`——写在 `engines.dsh` 里。超出这个范围的 DSH 会拒绝加载，
  而不是让它半载着坏掉。
- Node.js 版本跟着这个 DSH 版本走。DSH 0.2.3 要求 Node `24.22.3+`（或 `26.13.1+`）；插件代码本身
  只要 `>=20`，但它跑在 DSH 里，下限以 DSH 为准。
- 一个描述你 LoRA 的 JSON 文件，见[数据契约](#数据契约)。

## 安装

**如果之前装过这份面板的旧副本，先停用它。** 两份同时启用会各自注册 `GET /lora-panel/meta`，
DSH 会拒绝重复路由。

1. 克隆到固定位置：

   ```bash
   git clone https://github.com/O0W2E1N7/dsh-lora-panel.git
   ```

2. 在 **Plugins** 页面把这个目录加成本地 bundle，用绝对路径的 `file:` 形式，例如
   `file:/absolute/path/to/dsh-lora-panel`。DSH 会把它链进 profile 的 `node_modules`，从
   `package.json` 读 `dsh.bundle.patch`，应用 `cordis.patch.yml` 里那一行。
3. 条目提示 `restart-required` 时重启 DSH。
4. 从左侧栏打开「LoRA 面板」。

以后升级：在那个目录 `git pull`，重启。

## 数据契约

整个插件就是一个 JSON 对象的查看器。顶层是**文件名 → 元数据**的映射：

```json
{
  "BunnySlop_MOSS.safetensors": {
    "alias": "slopm",
    "base": "MOSS Image",
    "base_group": "MOSS",
    "kind": "style",
    "civitai_title": "BunnySlop AI Style 『MOSS | Anima | Illustrious』",
    "civitai_version": "MOSS v6.9",
    "civitai_base": "MOSS Image",
    "civitai_confidence": "exact",
    "trigger": "@sl0p",
    "default_weight": 0.6,
    "loader": "LoraLoaderModelOnly",
    "note": "Stylised volume and gloss."
  }
}
```

每个字段都可选。卡片对各字段的实际处理：

| 字段 | 类型 | 卡片上怎么用 | 缺失时 |
|---|---|---|---|
| `civitai_title` | string | 标题行，原样输出，方括号后缀保留 | 回退到文件名 |
| `civitai_version` | string | `版本` 行 | `—` |
| `alias` | string | `别名` 行 | `—` |
| `kind` | string | `类型` 行（`style` / `character` / `costume` / `slider` / `control`） | `—` |
| `trigger` | string | `触发词` 行 | `—` |
| `default_weight` | number \| null | `权重` 行，以及复制串里的权重 | **权重待填**；点击只提示，不复制 |
| `loader` | string | 为 `LoraLoader` 时加「需串联 CLIP」徽标 | 无徽标 |
| `base_group` | string | **分组依据** | 归入「未分组」 |
| `civitai_version_id` | number | **样图来源**：`/api/v1/model-versions/<id>` | 回退到 `version_id`，两者都没有则不取样图 |
| `version_id` | number | 旧字段，样图来源的备选 | — |
| `civitai_url` | string | 大图浮层里的「在 Civitai 打开」链接 | 不显示链接 |
| `base` | string | 不显示（留给以后按底座筛选） | — |
| `civitai_base` | string | 不显示 | — |
| `civitai_confidence` | string | 不显示（来源标记） | — |
| `trigger_alt` | string | 不显示（注意事项或备选写法） | — |
| `note` | string | v0.1 不显示 | — |

只有有限数值才算权重。字符串 `"0.6"` 视为缺失——这是故意的：复制出来的串必须能被 `--lora` 解析。

值不是 JSON 对象的条目会被跳过并计数，面板会告诉你跳过了几条，而不是静默丢掉。

### 分组顺序

固定前缀：`MOSS` → `Anima` → `Illustrious / SDXL` → `Pony`。其它 `base_group` 按在文件里**首次出现的
顺序**排在后面，缺 `base_group` 的归到最后的「未分组」。

`examples/lora_meta.sample.json` 是一份两条记录、字段齐全的样例。

### 文件在哪

默认路径：

```text
D:\CreativeModels\lora_meta.json
```

用 `LORA_PANEL_META` 环境变量覆盖，值由启动 DSH 的那个进程继承，在 Host 模块加载时读一次：

```powershell
$env:LORA_PANEL_META = 'D:\ai\my-loras.json'
```

```bash
export LORA_PANEL_META="$HOME/ai/my-loras.json"
```

文件存成 UTF-8。带 BOM 也能读（Host 会在解析前剥掉）；JSON 语法错则不能——面板显示
`parse-failed` 加解析器原文，并给一个**重试**按钮。

## Civitai 样图

台账里 `civitai_version_id`（或旧的 `version_id`）写了版本的条目，卡片顶部会显示该版本的样图，
省掉"这个名字到底是哪个画风"的来回翻页。

- **取哪张图**：`GET https://civitai.com/api/v1/model-versions/<versionId>` 返回的 `images`，
  只留 `type=image`、`nsfwLevel < 16`（blocked 的直链通常 404），每版最多 6 张。版本级比模型级准：
  同一个模型下的 Anima 版和 MOSS 版样图不会混。
- **不阻塞列表**：第一次打开先只读本地缓存（毫秒级返回），缺的版本由页面用 3 个并发逐支补，
  顶部显示「样图补全中 · 还剩 N」；补完自己出现。台账那一路始终不等 Civitai。
- **看大图**：点缩略图开浮层，←/→ 翻页、Esc 关闭，底部「在 Civitai 打开」指向 `civitai_url`。
- **缓存**：默认 `~/.lora-panel/covers`（Windows 是 `%USERPROFILE%\.lora-panel\covers`），
  `meta/<versionId>.json` 存图片列表（7 天有效，抓失败记 1 小时），`img/<versionId>-<i>-w<宽>.jpg`
  存图片本身。要强制刷新就删对应文件。
- **出网**：默认直连。机器上只有代理能到 Civitai 时设 `LORA_PANEL_PROXY`，例如
  `http://127.0.0.1:7897`；代理不可用会自动回退直连，探测结果缓存 60 秒。
- 图片一律经 Host 路由转发（`<img>` 带 owner Cookie），浏览器不直接连 `image.civitai.com`。

两个环境变量都在 Host 模块加载时读一次：

```powershell
$env:LORA_PANEL_CACHE = 'D:\ai\lora-covers'
$env:LORA_PANEL_PROXY = 'http://127.0.0.1:7897'
```

## 权限与隐私

- Host 只有三条路由，全部 `auth: 'required'`（仅 owner peer）：`GET /lora-panel/meta`、
  `GET /lora-panel/covers`、`GET /lora-panel/cover`。非 owner peer → `403`；非 `GET` → `405`；
  JSON 响应带 `cache-control: no-store`。
- 只读一个文件：上面那个台账路径。不列目录、不 glob、不碰第二个路径。
- 唯一的写盘是样图缓存目录（`LORA_PANEL_CACHE`）。台账永远只读；卸载插件时侧栏条目和页面一起
  消失，缓存目录留着，删掉不影响下次重抓。
- 图片路由的参数只接受数字：`version` 正整数、`i` 0–5、`w` ∈ {256, 900}，缓存文件名由这三个数字
  拼成，没有可注入的路径片段。
- 唯一的外部请求是 `civitai.com` 与它的图片 CDN（`image.civitai.com` → `blobs-b2.civitai.com`）。

## 出错时

面板把原因画在错误卡上，带一个**重试**按钮，不会拿旧数据冒充当前数据。

| 情况 | 看到什么 |
|---|---|
| 文件不存在或读不了 | `unreadable`，附 `errno` 代码与原文 |
| 文件不是合法 JSON | `parse-failed`，附解析器原文 |
| 顶层不是对象映射 | `shape` |
| Host 回了非 2xx 状态 | `HTTP <状态码>`（不带额外说明） |
| 请求根本没到 Host | 网络错误 |
| Host 回了 200 但响应体不是 JSON | `parse-failed`（坏的是响应体，不是网络） |

## 兼容性

`engines.dsh` 是 `^0.2.3-alpha.2`，接受 `0.2.3-alpha.2` 到 `0.2.x`，拒绝 `0.3.0`。版本范围检查
保证不了更新的 `0.2.x` 一定没动过侧栏 slot 和 client 清单格式——升级前看 DSH 自己的
`docs/upgrade-guide`。真动了，插件会在安装阶段被拒（插件管理器里显示 `incompatible-version`），
而不是半载着坏掉。要放宽范围，先在新版本上把面板实际跑一遍。

面板只用 `--dsw-alias-*` 设计令牌，跟随当前主题。

## 文件结构

| 文件 | 作用 |
|---|---|
| `index.js` | Host 半侧：三条路由，读台账；抓 Civitai 样图清单并按需下载图片到缓存。 |
| `client.js` | Client 半侧：`sidebar.panellist` 条目、主页面、样图条与大图浮层、zh/en 界面文案。 |
| `cordis.patch.yml` | 本 bundle 插入的唯一一行加载器配置。 |
| `locale/*.json` | **插件详情页**的标题与说明——不是面板界面文案。 |
| `icon.svg` | 插件管理器显示的包图标；侧栏那一行用的是 `client.js` 里的内联图标。 |
| `examples/lora_meta.sample.json` | 最小数据文件。 |

## 许可证

MIT，见 [LICENSE](LICENSE)。
