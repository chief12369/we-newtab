# WE 新标签页

把 **Wallpaper Engine** 的壁纸搬进浏览器新标签页。

打开新标签页就是你的动态壁纸 —— 真正的场景渲染，不是截图，不是 GIF。
**关掉标签页就彻底停止**，没有后台进程，不占 GPU。

![预览](screenshots/banner.jpg)

▶ [看 13 秒演示片](promo.mp4)

```bash
git clone https://github.com/chief12369/we-newtab.git
# Edge / Chrome → 扩展管理页 → 开发人员模式 → 加载已解压的扩展程序 → 选这个文件夹
```

---

## 它解决什么问题

Wallpaper Engine 只美化桌面，浏览器新标签页永远是空白的。而现成的动态壁纸扩展要么只能用固定图库，要么读不了 WE 的壁纸库。

这个扩展做两件事：

1. **直接读你的 WE 壁纸库** —— 选一次创意工坊目录，自动识别场景壁纸（`scene.pkg`）和视频壁纸，复制进浏览器本地存储。之后不再需要 Steam 或 Wallpaper Engine 在运行。
2. **只在新标签页里渲染** —— 没有常驻 service worker、没有本地服务器、没有桌面进程。标签页一关，WebGL 上下文销毁，占用归零。

## 特性

- **真·场景渲染**：解析 `scene.pkg`，还原图层、粒子、效果链、鼠标视差、SceneScript
- **秒开**：打开新标签页不再转圈 —— 先瞬间显示上次渲染的首帧（没有就用预览图）当占位图，实时画面就绪后交叉淡入接替
- **关掉就停**：切走标签页自动暂停，关掉标签页完全停止
- **本地优先**：壁纸存在 IndexedDB，不上传、不联网、无账号
- **省电可控**：帧率上限 60 / 30 / 20 / 10 可选
- **界面干净**：时钟、日期、搜索框都可单独关掉
- 0 依赖构建，不需要 npm install，加载即用

## 安装

### Edge

1. 打开 `edge://extensions/`
2. 左下角开启 **开发人员模式**
3. 点 **加载解压缩的扩展**，选择本仓库文件夹
4. 新开标签页 → 点「选择创意工坊文件夹」

### Chrome

同上，把 `edge://extensions/` 换成 `chrome://extensions/`。

### 壁纸目录在哪

```
C:\Program Files (x86)\Steam\steamapps\workshop\content\431960
```

Steam 库不在 C 盘的话，在你自己的库路径下找 `steamapps\workshop\content\431960`。

## 支持范围

| 类型 | 支持 | 说明 |
|---|---|---|
| 场景壁纸 `scene.pkg` | ✅ | 完整实时渲染 |
| 视频壁纸 `mp4` / `webm` | ✅ | 循环静音播放 |
| 图片壁纸 | ✅ | — |
| 网页壁纸 `index.html` | ❌ | 子资源需要 HTTP 环境，扩展内加载不了 |

## 工作原理

浏览器不能直接跑 WE 的场景壁纸 —— 那是 DirectX + HLSL 写的着色器，浏览器只认 WebGL。所以：

```
scene.pkg ──► WebWallGL（HLSL→WebGL 转译 + 场景装配）──► canvas
                   ▲
              sandbox 页（允许 eval）
```

**为什么渲染放在 sandbox 页**

场景壁纸可以带 SceneScript，渲染库用 `new Function` 执行它，而 MV3 扩展页面的 CSP 禁止 `unsafe-eval`。
所以 `manifest.json` 声明了一个 sandbox 页面，它有独立 CSP 允许 eval；新标签页把 `scene.pkg` 的
ArrayBuffer 通过 `postMessage` 传进去，渲染完回传状态。

**踩过的坑：沙箱是不透明源（opaque origin）**

sandbox 页没有同源身份，有几个 Web 存储 API 一碰就抛 `SecurityError`，而且连 `typeof` 都不行：

| API | 后果 | 处理 |
|---|---|---|
| `caches` | 渲染库探测缓存能力时直接抛异常，**所有场景壁纸都挂不上** | 遮成 `undefined`，库自动回落内存 Map |
| `localStorage` | 壁纸脚本第一行 `var ls = localStorage` 就炸 | 换成内存 Storage 实现 |
| `sessionStorage` | 同上 | 同上 |

所以 `sandbox.html` 在加载引擎之前先跑一小段 shim。代价是缓存不跨标签页 —— 对壁纸来说无所谓。

万一某个版本 CSP 仍然拦截 eval，`sandbox.js` 会自动降级为「关闭脚本」重挂一次，画面不丢。

**数据存在哪**

- 壁纸文件：IndexedDB
- 当前壁纸与设置：`localStorage`
- 壁纸原文件只读，清空在设置抽屉底部

## 界面

| 设置 | 选壁纸 |
|---|---|
| ![](screenshots/settings.jpg) | ![](screenshots/picker.jpg) |

## 实测

一张真实的 4K 场景壁纸（26.2 MB `scene.pkg`，含自定义着色器）：

| 指标 | 结果 |
|---|---|
| 解析 + 首帧 | 646 ms |
| 场景信息 | 3840×2160，4 图层，含粒子 |
| 渲染循环 | 连续 5 帧互不相同（实时动画正常） |
| fps | 27（软件渲染 SwiftShader 下，真显卡跑满） |

## 已知限制

- 场景壁纸兼容性取决于渲染库对特定特效/脚本的支持，部分壁纸可能表现不完整
- 网页壁纸暂不支持
- 需要 Chromium 内核浏览器（Edge / Chrome / Brave 等），Firefox 未测试

## 致谢

- [WebWallGL](https://github.com/oneincase/webwallgl) —— 浏览器端 WE 渲染核心（MIT）

## 许可

MIT。本项目不分发任何 WE 创意工坊素材，壁纸版权归各自作者所有，仅供本机使用。
