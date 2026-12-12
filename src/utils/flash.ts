/**
 * The "look here" pulse that is shown at the target of a jump between a PDF and its annotation note:
 * it is fully on almost instantly, holds for a moment and then fades out softly. There is nothing to wait
 * for (it is at full strength right away) and nothing that strobes.
 */
const FLASH_OFFSETS = [0, 0.12, 0.3, 1];
const FLASH_TIMING: KeyframeAnimationOptions = { duration: 650, easing: 'ease-out' };

const keyframes = (off: Keyframe, on: Keyframe): Keyframe[] => {
    return [off, on, on, off].map((keyframe, i) => ({ ...keyframe, offset: FLASH_OFFSETS[i] }));
};

/** Pulse the opacity of an element that is otherwise invisible (`opacity: 0`). Its color comes from styles.css. */
export function flashOpacity(el: HTMLElement, peak = 0.75): Animation {
    return el.animate(keyframes({ opacity: 0 }, { opacity: peak }), FLASH_TIMING);
}
