// Entry point: seasoned-crowd pyramid, soft crowd scoring (see strategy.ts).
import { runBot } from './vendor/makefun-bot.ts';
import { createBot, DEFAULT_KNOBS } from './strategy.ts';

await runBot(createBot(DEFAULT_KNOBS));
