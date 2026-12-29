import { getSmoothStepPath, getStraightPath, Position } from '@xyflow/react';

export interface DraggableEdgePathParams {
  sourceX: number;
  sourceY: number;
  targetX: number;
  targetY: number;
  sourcePosition: Position;
  targetPosition: Position;
  offset?: number;
}

export interface DraggableEdgePathResult {
  edgePath: string;
  labelX: number;
  labelY: number;
  distance: number;
  usedStraight: boolean;
}

/**
 * DraggableEdge 渲染与交叉线检测共同使用的唯一路径计算函数（S0 R4 同源收口）。
 * 严格保持与既有 DraggableEdge 行为一致：
 * - distance < 30：使用直线 getStraightPath
 * - 30 <= distance < 50：收敛 offset 至 [5, min(distance / 2.5, 20 + offset)]
 * - distance >= 50：offset = 20 + offset，使用 borderRadius=0 的 getSmoothStepPath
 */
export function computeDraggableEdgePath({
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  offset = 0,
}: DraggableEdgePathParams): DraggableEdgePathResult {
  const safeOffset = Number.isFinite(offset) ? offset : 0;
  const dx = Math.abs(targetX - sourceX);
  const dy = Math.abs(targetY - sourceY);
  const distance = Math.sqrt(dx * dx + dy * dy);

  if (distance < 30) {
    const [edgePath, labelX, labelY] = getStraightPath({
      sourceX,
      sourceY,
      targetX,
      targetY,
    });
    return { edgePath, labelX, labelY, distance, usedStraight: true };
  }

  let dynamicOffset = 20 + safeOffset;
  if (distance < 50) {
    dynamicOffset = Math.max(5, Math.min(distance / 2.5, 20 + safeOffset));
  }

  const [edgePath, labelX, labelY] = getSmoothStepPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
    borderRadius: 0,
    offset: dynamicOffset,
  });
  return { edgePath, labelX, labelY, distance, usedStraight: false };
}
