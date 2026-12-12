**简体中文** | [English](./0002-entries-and-files-over-single-table.en.md)

# ADR-0002：采用 `entries + files` 两层模型而非纯单表自引用 `documents`

- 状态：已采纳
- 日期：2026-12-12

## 背景
为了统一多文件 Case 与单文件 Memory Card / Wiki，底层数据模型存在两种备选：
1. 纯单表 `documents`（通过 `parent_id` 自引用实现分组）；
2. 两层结构 `entries`（逻辑载体与热元数据）+ `files`（平铺文本文件与正文内容），并在 API 层额外提供面向单文件产品的 `DocumentAPI` 语法糖。

## 决策
采用 **`entries + files` 两层存储模型**，配合 **`EntryAPI` + `DocumentAPI` 双封装**。

## 理由
1. **并发锁粒度独立**：`entries.revision` 与 `files.revision` 严格解耦——Web 上点收藏、改标签或归档绝不会与并发编辑正文的 Agent 产生 `REVISION_CONFLICT`。
2. **PostgreSQL 物理冷热分离**：列表页、首页时间轴与索引扫描只读极瘦的 `entries` 热表，避免与占大头行数的正文和 TOAST 数据混在同一张表上引发索引膨胀与 VACUUM 压力。
3. **不变量显式写进 Schema**：两层结构天然封死无限嵌套目录树，且明确区分哪些字段属于载体（`archived / tags / meta`）、哪些属于文件（`body / snapshots / next_seq`）。
4. **未来演化弹性**：单文件产品（如 Wiki）未来若需给页面挂第二份文本投影（交互 HTML、原文转写等），无需迁移 Schema。

## 代价与约束
- 存储层多维护一张表；通过 `DocumentAPI` 对单文件调用方完全隐藏 `filename`，消除使用心智负担。
