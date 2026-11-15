import { DeskService } from "../backend/service.mjs";
const service = new DeskService();
const { revision } = await service.configuration();
const result = await service.slim(revision);
console.log(
  `已精简启用配置：${result.agents.length} 个智能体，${result.tasks.length} 个业务任务。历史记录保留。`,
);
