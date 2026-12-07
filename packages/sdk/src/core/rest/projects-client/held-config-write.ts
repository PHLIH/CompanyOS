export interface HeldConfigWrite {
  held: true;
  change_request: { cr_id: string; number: number; url: string };
  message: string;
}

export type ConfigWriteResult<Applied, Held extends HeldConfigWrite = HeldConfigWrite> = Applied | Held;
