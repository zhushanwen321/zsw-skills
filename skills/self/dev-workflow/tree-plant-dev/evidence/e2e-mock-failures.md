# mock 不能替代真实集成的历史反例（论据 A2 证据）

来源：~/.tree-plant/video-server/master/qqmusic-v2-design-20261216/run/e2e-compression-plan.md 7.1 节
- E9：CDP 断开状态要等下一次连接轮询才生效，窗口内点播走另一路径——模拟「已断开」无法证明真实时序正确
- SJ4：旧探针 401ms 报告通过，实际读取到前一 case 留下的状态，形成假阳性
