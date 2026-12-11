export const experimentDesignId = "9667ead4-c459-4d4c-a71b-c2d0992bc7b8";
export const experimentPlanFile = "实验方案.md";
export const experimentConditions = [
  ["run", "项目怎么运行", "启动方式、依赖服务、测试入口"],
  ["deployment", "项目部署在哪", "可用的主机、容器或测试环境"],
  ["resources", "有哪些资源可用", "设备、数据、算力或现有测试工具"],
];

export const isResearchResult = run => run?.status === "done" &&
  Array.isArray(run.state?.report_files) && run.state.report_files.includes("研究结论.md");
