import { createWorkflow, createStep } from "@mastra/core/workflows";
import { z } from "zod";
import fs from "fs/promises";
import path from "path";

// 定义数据结构
interface PlanStep {
  id: string;
  title: string;
  description: string;
  dependencies?: string[];
}

interface Plan {
  task: string;
  steps: PlanStep[];
  replan?: string[];
}

interface StepResult {
  stepId: string;
  result: string;
}

// 步骤解析和排序函数
function parsePlan(planText: string): Plan {
  try {
    // 尝试从文本中提取JSON
    const jsonMatch =
      planText.match(/```json\s*([\s\S]*?)\s*```/) ||
      planText.match(/\{[\s\S]*\}/);

    if (jsonMatch) {
      const jsonStr = jsonMatch[1] || jsonMatch[0];
      return JSON.parse(jsonStr);
    }

    // 如果没有找到JSON格式，尝试直接解析
    return JSON.parse(planText);
  } catch (error) {
    console.error("Failed to parse plan:", error);
    // 返回默认结构
    return {
      task: "解析计划失败",
      steps: [],
      replan: [],
    };
  }
}

// 拓扑排序，根据依赖关系确定执行顺序
function topologicalSort(steps: PlanStep[]): PlanStep[] {
  const stepMap = new Map(steps.map((step) => [step.id, step]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const result: PlanStep[] = [];

  function visit(stepId: string) {
    if (visiting.has(stepId)) {
      throw new Error(`Circular dependency detected involving step: ${stepId}`);
    }
    if (visited.has(stepId)) {
      return;
    }

    const step = stepMap.get(stepId);
    if (!step) {
      console.warn(`Step ${stepId} not found, skipping`);
      return;
    }

    visiting.add(stepId);

    // 先访问所有依赖步骤
    const dependencies = step.dependencies || [];
    for (const depId of dependencies) {
      visit(depId);
    }

    visiting.delete(stepId);
    visited.add(stepId);
    result.push(step);
  }

  // 访问所有步骤
  for (const step of steps) {
    if (!visited.has(step.id)) {
      visit(step.id);
    }
  }

  return result;
}

/*
  整体流程:
  1. 计划制定 (Plan)
  2. 主任务执行 (Master Execution)
  3. 条件判断 (Condition Check) 判断 plan 中 requires_replan 字段
     - 如果需要重新计划 (requires_replan=true) -> 重新计划 (Replan) -> 回到主任务执行 (Master Execution)
     - 如果不需要重新计划 (requires_replan=false) ->  master 输出结果 -> 结束
 */
const execPlanStep = createStep({
  id: "exec-plan",
  inputSchema: z.object({
    query: z.string(),
  }),
  outputSchema: z.object({
    newPlan: z.string(),
    masterHistory: z.array(
      z.object({
        role: z.string(),
        content: z.any(),
      }),
    ),
  }),
  execute: async ({ inputData, mastra }) => {
    const { query } = inputData;

    const agent = mastra.getAgent("planAgent");
    const stream = await agent.streamVNext(
      [
        {
          role: "user",
          content: query,
        },
      ],
      { modelSettings: { temperature: 0 }, maxSteps: 100 },
    );

    for await (const chunk of stream.textStream) {
      process.stdout.write(chunk);
    }
    process.stdout.write("\n");

    const fullOutput = await stream.getFullOutput();

    // 保存 plan 内容到 Markdown 文件
    try {
      const dataDir = path.join(__dirname, "../data");
      await fs.mkdir(dataDir, { recursive: true });

      await fs.writeFile(
        path.join(dataDir, "plans.md"),
        fullOutput.text,
        "utf8",
      );
      console.log("Plan saved to ../data/plans.md");
    } catch (error) {
      console.error("Failed to save plan:", error);
    }

    return {
      newPlan: fullOutput.text,
      masterHistory: [
        {
          role: "user",
          content: fullOutput.text,
        },
      ],
    };
  },
});

const execSingleStepStep = createStep({
  id: "exec-single-step",
  inputSchema: z.object({
    currentStep: z.object({
      id: z.string(),
      title: z.string(),
      description: z.string(),
      dependencies: z.array(z.string()).optional(),
    }),
    dependencyResults: z.array(
      z.object({
        stepId: z.string(),
        result: z.string(),
      }),
    ),
    masterHistory: z.array(
      z.object({
        role: z.string(),
        content: z.any(),
      }),
    ),
  }),
  outputSchema: z.object({
    stepResult: z.object({
      stepId: z.string(),
      result: z.string(),
    }),
    masterHistory: z.array(
      z.object({
        role: z.string(),
        content: z.any(),
      }),
    ),
  }),
  execute: async ({ inputData, mastra }) => {
    const { currentStep, dependencyResults, masterHistory } = inputData;

    // 构建上下文信息
    let contextMessage = `执行步骤: ${currentStep.title}\n描述: ${currentStep.description}`;

    if (dependencyResults.length > 0) {
      contextMessage += "\n\n依赖步骤的执行结果:";
      for (const depResult of dependencyResults) {
        contextMessage += `\n- 步骤 ${depResult.stepId}: ${depResult.result}`;
      }
    }

    const agent = mastra.getAgent("masterAgent");

    const stream = await agent.streamVNext(
      [
        {
          role: "user",
          content: contextMessage,
        },
      ],
      {
        modelSettings: { temperature: 0 },
        maxSteps: 100,
      },
    );

    for await (const chunk of stream.textStream) {
      process.stdout.write(chunk);
    }
    process.stdout.write("\n");

    const result = await stream.getFullOutput();

    const newHistory = [...masterHistory, ...result.response.messages];

    console.log(`✓ 完成步骤: ${currentStep.title}`);

    return {
      stepResult: {
        stepId: currentStep.id,
        result: result.text || "步骤执行完成",
      },
      masterHistory: newHistory,
    };
  },
});

const execStepsLoopStep = createStep({
  id: "exec-steps-loop",
  inputSchema: z.object({
    newPlan: z.string(),
    masterHistory: z.array(
      z.object({
        role: z.string(),
        content: z.any(),
      }),
    ),
  }),
  outputSchema: z.object({
    newPlan: z.string(),
    masterHistory: z.array(
      z.object({
        role: z.string(),
        content: z.any(),
      }),
    ),
  }),
  execute: async ({ inputData, mastra }) => {
    const { newPlan } = inputData;
    let masterHistory = [...inputData.masterHistory];

    // 解析计划
    const plan = parsePlan(newPlan);

    if (plan.steps.length === 0) {
      console.log("没有找到可执行的步骤，使用原有逻辑");
      // 如果没有步骤，回退到原有的整体执行逻辑
      const agent = mastra.getAgent("masterAgent");
      const stream = await agent.streamVNext(
        [{ role: "user", content: newPlan }],
        {
          context: masterHistory.length ? (masterHistory as any) : undefined,
          modelSettings: { temperature: 0 },
          maxSteps: 100,
        },
      );

      for await (const chunk of stream.textStream) {
        process.stdout.write(chunk);
      }
      process.stdout.write("\n");

      const result = await stream.getFullOutput();
      masterHistory = [...masterHistory, ...result.response.messages];
    } else {
      // 按步骤执行
      console.log(`开始执行计划: ${plan.task}`);
      console.log(`共 ${plan.steps.length} 个步骤`);

      // 拓扑排序确定执行顺序
      const sortedSteps = topologicalSort(plan.steps);
      const stepResults: StepResult[] = [];

      for (const step of sortedSteps) {
        console.log(`\n执行步骤: ${step.id} - ${step.title}`);

        // 获取依赖步骤的结果
        const dependencyResults = stepResults.filter((result) =>
          step.dependencies?.includes(result.stepId),
        );

        // 执行单个步骤
        const stepExecution = await execSingleStepStep.execute({
          inputData: {
            currentStep: step,
            dependencyResults,
            masterHistory,
          },
          mastra,
        } as any);

        // 更新历史和结果
        masterHistory = stepExecution.masterHistory;
        stepResults.push(stepExecution.stepResult);
      }

      console.log(`\n✓ 所有步骤执行完成`);
    }

    // 保存 master history 到 JSON 和 Markdown 文件
    try {
      const dataDir = path.join(__dirname, "../data");
      await fs.mkdir(dataDir, { recursive: true });

      // 保存 JSON 文件
      await fs.writeFile(
        path.join(dataDir, "master-history.json"),
        JSON.stringify(masterHistory, null, 2),
        "utf8",
      );

      // 保存 Markdown 文件 - 只保留文字内容，过滤掉JSON结构
      const historyMarkdown = masterHistory
        .map((msg) => {
          let content = "";

          if (typeof msg.content === "string") {
            // 情况1: content 是字符串
            content = msg.content;
          } else if (Array.isArray(msg.content)) {
            // 情况2: content 是数组
            const texts = msg.content
              .map((item: any) => {
                if (
                  (item.type === "text" || item.type === "reasoning") &&
                  item.text
                ) {
                  return item.text;
                }
                if (
                  item.type === "tool-result" &&
                  item.output?.value?.result &&
                  typeof item.output.value.result === "string"
                ) {
                  return item.output.value.result;
                }
                return null;
              })
              .filter((t: any) => t && t.trim());

            content = texts.join("\n\n");
          } else if (msg.content && typeof msg.content === "object") {
            // 情况3: content 是对象
            if (msg.content.text) {
              content = msg.content.text;
            } else if (msg.content.result) {
              content = msg.content.result;
            }
          }

          if (!content || !content.trim()) return null;

          return `**${msg.role}**:\n\n${content.trim()}`;
        })
        .filter((msg) => msg !== null)
        .join("\n\n---\n\n");

      await fs.writeFile(
        path.join(dataDir, "master-history.md"),
        historyMarkdown,
        "utf8",
      );

      console.log(
        "Master history saved to ../data/master-history.json and ../data/master-history.md",
      );
    } catch (error) {
      console.error("Failed to save master history:", error);
    }

    return {
      newPlan,
      masterHistory,
    };
  },
});

const execReplanStep = createStep({
  id: "exec-replan",
  inputSchema: z.object({
    prevPlan: z.string(),
    masterHistory: z.array(
      z.object({
        role: z.string(),
        content: z.any(),
      }),
    ),
  }),
  outputSchema: z.object({
    newPlan: z.string(),
    masterHistory: z.array(
      z.object({
        role: z.string(),
        content: z.any(),
      }),
    ),
  }),
  execute: async ({ inputData, mastra }) => {
    const { prevPlan } = inputData;

    const agent = mastra.getAgent("replanAgent");

    const stream = await agent.streamVNext(
      [
        {
          role: "user",
          content: "根据之前的计划执行情况，分析还需要新增哪些步骤来完成任务",
        },
      ],
      {
        context: inputData.masterHistory.length
          ? (inputData.masterHistory as any)
          : undefined,
        modelSettings: { temperature: 0 },
        maxSteps: 100,
      },
    );

    for await (const chunk of stream.textStream) {
      process.stdout.write(chunk);
    }
    process.stdout.write("\n");

    const result = await stream.getFullOutput();

    // 解析原计划和增量步骤
    const originalPlan = parsePlan(prevPlan);
    const incrementalResult = parsePlan(result.text);

    // 合并步骤：原步骤 + 新增步骤
    const mergedSteps = [
      ...originalPlan.steps,
      ...(incrementalResult.steps || [])
    ];

    // 重新组装完整计划
    const mergedPlan = {
      task: originalPlan.task,
      steps: mergedSteps,
      replan: incrementalResult.replan || []
    };

    const mergedPlanText = JSON.stringify(mergedPlan, null, 2);

    const newHistory = [
      ...inputData.masterHistory,
      {
        role: "user",
        content: mergedPlanText,
      },
    ];

    // 追加 replan 内容到 Markdown 文件
    try {
      const dataDir = path.join(__dirname, "../data");
      await fs.mkdir(dataDir, { recursive: true });

      const plansFilePath = path.join(dataDir, "plans.md");

      // 追加 replan 内容到文件
      const replanContent = `\n\n---\n\n增量步骤:\n${result.text}\n\n合并后的完整计划:\n${mergedPlanText}`;

      await fs.appendFile(plansFilePath, replanContent, "utf8");
      console.log("Replan added to ../data/plans.md");
    } catch (error) {
      console.error("Failed to save replan:", error);
    }

    return {
      newPlan: mergedPlanText,
      masterHistory: newHistory,
    };
  },
});

const loopWorkflow = createWorkflow({
  id: "loop-workflow",
  inputSchema: z.object({
    newPlan: z.string(),
    masterHistory: z.array(
      z.object({
        role: z.string(),
        content: z.any(),
      }),
    ),
  }),
  outputSchema: z.object({
    newPlan: z.string(),
    masterHistory: z.array(
      z.object({
        role: z.string(),
        content: z.any(),
      }),
    ),
  }),
})
  .then(execStepsLoopStep)
  .map(async ({ inputData }) => {
    const { newPlan } = inputData;
    return { prevPlan: newPlan, ...inputData };
  })
  .then(execReplanStep)
  .commit();

export const agentWorkflow = createWorkflow({
  id: "agent-workflow",
  description:
    "Agent workflow with plan, master execution, and conditional replanning",
  inputSchema: z.object({
    query: z.string(),
  }),
  outputSchema: z.object({
    finalResult: z.string(),
  }),
})
  .then(execPlanStep)
  .dountil(loopWorkflow, async ({ inputData }) => {
    const { newPlan } = inputData;
    const regex = /"requires_replan":\s*false/;
    const hasMatch = regex.test(newPlan);
    return hasMatch;
  })
  .map(async ({ inputData }) => {
    const { newPlan } = inputData;
    return { plan: newPlan, ...inputData };
  })
  .then(execStepsLoopStep)
  .commit();
