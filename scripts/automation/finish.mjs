/**
 * 结束本轮自动化并关闭自动化浏览器任务页（不会关闭用户原有标签页）。
 */
const SPACE_NAME = "boss-job-hunter-flow";
const entry = (await listTaskSpaces()).find((s) => s.name === SPACE_NAME);
if (!entry) {
  console.log("no flow task space to finish");
} else {
  const task = entry.ownership === "user" ? await claimTaskSpace(SPACE_NAME) : await useTaskSpace(SPACE_NAME);
  await task.finish({ keep: [] });
  console.log("flow task space finished");
}
