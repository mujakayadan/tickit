"""Create a soft alpha mask for one normalized presenter clip."""

import sys

import cv2
import mediapipe as mp
import numpy as np


def render_mask(source, target):
    video = cv2.VideoCapture(source, cv2.CAP_FFMPEG)
    if not video.isOpened():
        raise ValueError("Cannot read presenter clip")
    size = tuple(int(video.get(k)) for k in (cv2.CAP_PROP_FRAME_WIDTH, cv2.CAP_PROP_FRAME_HEIGHT))
    mask = cv2.VideoWriter(target, cv2.VideoWriter_fourcc(*"FFV1"), video.get(cv2.CAP_PROP_FPS), size, False)
    try:
        if not mask.isOpened():
            raise ValueError("Cannot encode presenter mask")
        previous = None
        with mp.solutions.selfie_segmentation.SelfieSegmentation(model_selection=0) as model:
            while True:
                ok, frame = video.read()
                if not ok:
                    break
                rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
                confidence = model.process(rgb).segmentation_mask
                alpha = np.clip((confidence - 0.24) / 0.55, 0, 1)
                if previous is not None:
                    alpha = 0.8 * alpha + 0.2 * previous
                previous = alpha
                mask.write(cv2.GaussianBlur((alpha * 255).astype(np.uint8), (5, 5), 0))
        if previous is None:
            raise ValueError("Empty presenter clip")
    finally:
        video.release()
        mask.release()


if __name__ == "__main__":
    render_mask(*sys.argv[1:])
