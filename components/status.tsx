"use client"

import {
  AlertOctagonIcon,
  CheckCircle2Icon,
  CircleDashedIcon,
  ClockIcon,
  PauseCircleIcon,
  PencilLineIcon,
  XCircleIcon,
} from "lucide-react"
import { Badge, StatusDot } from "@/components/ui/badge"
import { STATUS_LABEL, jobStatusText } from "@/lib/format"
import type { JobStatus } from "@/lib/types"

export function JobStatusBadge({
  status,
  desiredState,
  openErrors = 0,
}: {
  status: JobStatus
  desiredState?: "pause" | "cancel" | "stop" | "restart" | null
  /** QA Q20: a completed job with open error rows says so instead of a plain "Selesai" */
  openErrors?: number
}) {
  if (status === "running" && desiredState) {
    const text = {
      pause: "Sedang menjeda…",
      cancel: "Sedang membatalkan…",
      stop: "Sedang menyelesaikan…",
      restart: "Menyiapkan ulang tabel…",
    }[desiredState]
    return (
      <Badge variant="warning">
        <CircleDashedIcon className="animate-spin" />
        {text}
      </Badge>
    )
  }
  switch (status) {
    case "running":
      return (
        <Badge variant="success">
          <StatusDot tone="success" pulse />
          {STATUS_LABEL.running}
        </Badge>
      )
    case "queued":
      return (
        <Badge variant="info">
          <ClockIcon />
          {STATUS_LABEL.queued}
        </Badge>
      )
    case "paused":
      return (
        <Badge variant="warning">
          <PauseCircleIcon />
          {STATUS_LABEL.paused}
        </Badge>
      )
    case "completed":
      if (openErrors > 0) {
        return (
          <Badge variant="warning">
            <AlertOctagonIcon />
            {jobStatusText(status, openErrors)}
          </Badge>
        )
      }
      return (
        <Badge variant="sage">
          <CheckCircle2Icon />
          {STATUS_LABEL.completed}
        </Badge>
      )
    case "failed":
      return (
        <Badge variant="danger">
          <AlertOctagonIcon />
          {STATUS_LABEL.failed}
        </Badge>
      )
    case "cancelled":
      return (
        <Badge variant="outline">
          <XCircleIcon />
          {STATUS_LABEL.cancelled}
        </Badge>
      )
    default:
      return (
        <Badge variant="neutral">
          <PencilLineIcon />
          {STATUS_LABEL.draft}
        </Badge>
      )
  }
}

export function ValidationBadge({
  status,
}: {
  status: "running" | "passed" | "failed" | "error" | "skipped"
}) {
  switch (status) {
    case "running":
      return (
        <Badge variant="info">
          <CircleDashedIcon className="animate-spin" />
          Berjalan
        </Badge>
      )
    case "passed":
      return (
        <Badge variant="success">
          <CheckCircle2Icon />
          Lolos
        </Badge>
      )
    case "failed":
      return (
        <Badge variant="danger">
          <XCircleIcon />
          Tidak cocok
        </Badge>
      )
    case "skipped":
      return <Badge variant="outline">Dilewati</Badge>
    default:
      return (
        <Badge variant="danger">
          <AlertOctagonIcon />
          Error
        </Badge>
      )
  }
}
