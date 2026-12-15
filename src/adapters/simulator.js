import { ChatAdapter } from './adapter.js';

/** Comments typed or generated in the host dashboard. Needs no TikTok credentials. */
export class SimulatorAdapter extends ChatAdapter {
  constructor() { super('simulator'); }
}
