import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CodeEditorWidget } from "../../src/widgets/CodeEditorWidget";
import { WidgetsProvider } from "../../src/widgets/WidgetsContext";
import { DEFAULT_PROBLEM } from "../../src/widgets/codeEditor/problem";
import { runJsTests } from "../../src/widgets/codeEditor/jsRunner";
import { runPyTests } from "../../src/widgets/codeEditor/pyRunner";

vi.mock("@monaco-editor/react", () => ({ default: () => null }));
vi.mock("../../src/widgets/codeEditor/jsRunner", () => ({ runJsTests: vi.fn() }));
vi.mock("../../src/widgets/codeEditor/pyRunner", () => ({ runPyTests: vi.fn() }));

const tests = [{ name: "adds two numbers", args: [1, 2], expected: 3 }];
const results = [{ name: tests[0].name, ok: true, expected: 3, actual: 3 }];

function renderEditor(props: React.ComponentProps<typeof CodeEditorWidget>) {
  render(
    <WidgetsProvider widgets={[]}>
      <CodeEditorWidget {...props} />
    </WidgetsProvider>,
  );
}

describe("Code editor Run tests button", () => {
  beforeEach(() => {
    vi.mocked(runJsTests).mockClear().mockResolvedValue({ results });
    vi.mocked(runPyTests).mockClear().mockResolvedValue({ results });
  });

  it.each([
    ["javascript", runJsTests],
    ["python", runPyTests],
  ] as const)("runs %s tests and shows results without a reporting callback", async (language, runTests) => {
    renderEditor({ params: { language, fnName: "add", tests } });

    fireEvent.click(screen.getByRole("button", { name: "Run tests" }));

    expect(await screen.findByText(/1 \/ 1 passed/)).toBeTruthy();
    expect(runTests).toHaveBeenCalledWith(DEFAULT_PROBLEM.starter[language], "add", tests);
  });

  it("reports a student run when the host supplies a callback", async () => {
    const onTestRun = vi.fn();
    renderEditor({ params: { language: "javascript", fnName: "add", tests }, onTestRun });

    fireEvent.click(screen.getByRole("button", { name: "Run tests" }));

    await waitFor(() => expect(onTestRun).toHaveBeenCalledTimes(1));
    expect(onTestRun).toHaveBeenCalledWith(expect.objectContaining({
      trigger: "student",
      language: "javascript",
      fnName: "add",
      results: [{ name: tests[0].name, ok: true }],
    }));
  });

  it.each([
    { language: "text", tests },
    { language: "javascript", tests: [] },
  ] as const)("omits the button for a $language editor without runnable tests", ({ language, tests }) => {
    renderEditor({ params: { language, tests: [...tests] } });

    expect(screen.queryByRole("button", { name: "Run tests" })).toBeNull();
  });
});
