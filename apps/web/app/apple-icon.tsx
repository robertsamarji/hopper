import { ImageResponse } from "next/og";

import { HOPPER_MARK_PATH } from "@/components/hopper-brand";

export const size = {
  height: 180,
  width: 180,
};

export const contentType = "image/png";

const AppleIcon = () =>
  new ImageResponse(
    <div
      style={{
        alignItems: "center",
        background: "#20201d",
        borderRadius: 36,
        display: "flex",
        height: "100%",
        justifyContent: "center",
        width: "100%",
      }}
    >
      <svg
        aria-hidden="true"
        fill="none"
        height="112"
        viewBox="0 0 20 20"
        width="112"
        xmlns="http://www.w3.org/2000/svg"
      >
        <path d={HOPPER_MARK_PATH} fill="#fafaf7" />
      </svg>
    </div>,
    size
  );

export default AppleIcon;
