# refs

VCPChat 参考项目目录，通过 Git Submodule 维护各个只读参考项目及其版本快照。

## 已收录项目

| 目录 | 仓库 | 默认分支 | 用途 / 备注 |
| --- | --- | --- | --- |
| `refs/blueprint` | https://github.com/xuzhen97/blueprint.git | `main` | Blueprint（DSH 可视化多智能体插件，AGPL-3.0-only，仅作架构与视觉逻辑参考） |

## 模块理解文档

- [blueprint-core-logic.md](./blueprint-core-logic.md)：VCPChat `modules/blueprint` 核心逻辑、协作原语与设计理解梳理。

## 常用操作

### 新增参考项目

```powershell
# 自动识别项目名与远端默认分支，并自动提交（不自动推送）
.\scripts\refs\add.ps1 https://github.com/org/demo.git

# 指定本地目录名 / 分支 / 暂不提交
.\scripts\refs\add.ps1 https://github.com/org/demo.git -Name my-demo -Branch main -NoCommit
```

### 更新参考项目

```powershell
# 更新 refs/ 下全部子项目
.\scripts\refs\update.ps1

# 仅更新指定子项目
.\scripts\refs\update.ps1 blueprint
```

### 彻底删除某个参考项目

```powershell
$name = "demo"
git submodule deinit -f "refs/$name"
git rm -f "refs/$name"
Remove-Item -Recurse -Force ".git\modules\refs\$name"
```
