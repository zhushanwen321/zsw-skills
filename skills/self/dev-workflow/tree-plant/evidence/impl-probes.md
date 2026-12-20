# D3 探针实测结论摘录（论据 A4/A5 证据）

来源：.tmp/impl-decisions.md §3.3、§3.6（macOS，Node 24.11.1，本机只读探针实测）
- sh times 内建：bash 3.2 / dash / zsh 三 shell 实测；直接子进程烧 150ms → 读 160-178ms
- 孙进程计入：150ms → 170-180ms；两个孙进程 150+100ms → 290-297ms（内核逐层累加）
- 后台孤儿不计入：close 时进程组残留可检测 → 记 unknown，不给偏小值
- 开销：sh -c true 20 次均值，裸命令 3.49ms vs 包装形态 3.30ms（噪声内，无可测墙钟差异）
- process.resourceUsage() 仅门禁进程自身（userCPUTime/systemCPUTime 字段本机核实）；Node 无 RUSAGE_CHILDREN 接口
- /usr/bin/time macOS 在场（2 位小数）；Linux GNU time 为独立软件包，非硬依赖
