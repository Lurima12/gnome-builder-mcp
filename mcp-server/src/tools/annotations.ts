export function readAnnotations(): {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
} {
  return { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
}

export function navAnnotations(): {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
} {
  return { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
}

export function mutateAnnotations(): {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
} {
  return { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
}
