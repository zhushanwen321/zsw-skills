# ADR-016：git 调用前提——locale 固定、参数防御、幂等不靠文案

状态：已裁决（lib 注释迁移落档）。

关联裁决：ADR-014（设施错误分类）、ADR-003（错误信息必须可操作）。

## 背景

门禁要靠 git 子进程的输出做判定与分类。输出文案随宿主 locale 变；外部引用直接进 argv 会被当成选项；空提交既可能真的没改动，也可能只是文案里说了 nothing to commit。

## 决策

1. git 子进程 locale 固定为 C：本机 LANG / LC_ALL 为空时 git 按环境语言输出，失败分类与幂等判定的文案前提全部失效；分类同时附中文等价文案作双保险，locale 注入失效时不至于全落「按 stderr 修复」一档。
2. 调用失败按 stderr 分类给恢复动作（身份缺失 / 非 git 仓 / index.lock / 输出超限 / 引用不存在 / 其它），不一律指向「作废交付重开」。
3. 外部引用进入 argv 前拒绝选项注入形态（以 - 开头会写任意文件或改变命令语义）；commit message 语义本身含空白，只拒 - 开头与控制字符；语义为 commit hash 的参数先经 rev-parse 核实形态。
4. 无改动不建空 commit 的幂等判定不读失败文案：改用 porcelain 对本 commit 的路径范围核空——路径无变化即返回 HEAD 供写回归重试，有变化仍提交失败才是真设施错误。
5. 快路径不省事实：loose ref 内容 40 位 hex 但对象缺失属于坏 ref，stat objects/<xx>/<38> 在场才直返，否则退回 git 命令。symref / loose ref / detached 直读文件只在读写同源的前提下免去子进程。

## 后果

分类与幂等判定的输入不随宿主环境漂移；含外来字符串的引用无法穿透到 git。落点：`lib/git.mjs`、`lib/queries.mjs`。
