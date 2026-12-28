import { defineExtension } from "../harness/define.ts";
import { type BashToolOptions, createBashTool } from "./bash.ts";
import { createEditTool } from "./edit.ts";
import { createReadTool, type ReadToolOptions } from "./read.ts";
import { createWriteTool } from "./write.ts";

export {
	type BashExecution,
	type BashPrepare,
	type BashToolInput,
	type BashToolOptions,
	createBashTool,
	createPowerShellTool,
	type PowerShellToolInput,
	type PowerShellToolOptions,
	type ShellOutputOptions,
} from "./bash.ts";
export { createEditTool, type EditToolDetails, type EditToolInput } from "./edit.ts";
export {
	DEFAULT_IMAGE_LIMITS,
	type ImageLimits,
	type ImageProcessor,
	imageLimits,
	type PreparedImage,
} from "./image-processor.ts";
export { createReadTool, type ReadToolDetails, type ReadToolInput, type ReadToolOptions } from "./read.ts";
export { createWriteTool, type WriteToolInput } from "./write.ts";

/** What `createCodingTools()` takes: `read`'s options, and `bash`'s own. */
export interface CodingToolsOptions extends ReadToolOptions {
	/**
	 * `bash`'s options beyond the shell call itself: `prepare`, which changes a command's working directory or
	 * environment before it runs (a session's identity in a program's environment, say), and `commandPrefix`. Its output
	 * limits are `maxLines` and `maxBytes` here.
	 */
	readonly bash?: BashToolOptions;
}

/**
 * The `coding-tools` extension: `read`, `write`, `edit`, and `bash`; nothing installs it automatically.
 * `createPowerShellTool()` adds `powershell`. `images` prepares the images `read` returns (see `ReadToolOptions`);
 * `maxLines` and `maxBytes` bound what `read` returns and what the model sees of `bash` (the defaults without them).
 * `bash` gives the bash tool options of its own (`prepare`, which changes a command's working directory or
 * environment before it runs, and `commandPrefix`); the `maxLines` and `maxBytes` above override any it names.
 */
export function createCodingTools(options: CodingToolsOptions = {}) {
	const limits = {
		...(options.maxLines === undefined ? {} : { maxLines: options.maxLines }),
		...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
	};
	return defineExtension({
		name: "coding-tools",
		tools: [
			createReadTool(options),
			createWriteTool(),
			createEditTool(),
			createBashTool({ ...options.bash, ...limits }),
		],
	});
}

/** `createCodingTools()` without an image processor. */
export const CodingTools = createCodingTools();
