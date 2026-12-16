import { initTts } from './tts.js';
import { initConsole } from './console.js';

initConsole();

window.addEventListener('load', () => {
    initTts();
});
