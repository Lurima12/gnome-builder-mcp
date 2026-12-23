import { spawn } from 'node:child_process';
import { log } from './log.js';

export interface Launcher {
  launchProject(projectPath: string): void;
}

export class FlatpakBuilderLauncher implements Launcher {
  launchProject(projectPath: string): void {
    try {
      const child = spawn('flatpak', ['run', 'org.gnome.Builder', '--project', projectPath], {
        detached: true,
        stdio: 'ignore',
      });
      child.on('error', (error: Error) => {
        log(`failed to launch org.gnome.Builder via flatpak: ${error.message}`);
      });
      child.unref();
    } catch (error) {
      log(
        `failed to launch org.gnome.Builder via flatpak: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}
