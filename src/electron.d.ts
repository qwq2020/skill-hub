// Minimal Electron shell API used to open a folder in the system file manager.
declare module "electron" {
	export const shell: {
		/** Opens a path with the system's default handler; resolves to an error message, or "" on success. */
		openPath(fullPath: string): Promise<string>;
	};
}