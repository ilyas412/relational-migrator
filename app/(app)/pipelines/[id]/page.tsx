"use client"

import * as React from "react"
import { useParams } from "next/navigation"
import useSWR from "swr"
import { api } from "@/lib/api"
import { useCan } from "@/lib/auth"
import type { Pipeline } from "@/lib/types"
import { PageHeader } from "@/components/app-shell"
import { Alert, Skeleton } from "@/components/ui/misc"
import { useToast } from "@/components/ui/toast"
import {
  PipelineEditor,
  type PipelineDraft,
} from "@/components/pipeline/editor"

export default function PipelineDetailPage() {
  const { id } = useParams<{ id: string }>()
  const toast = useToast()
  const canEdit = useCan("operator")
  const { data, error, mutate } = useSWR<{ pipeline: Pipeline }>(
    `/api/pipelines/${id}`,
    { revalidateOnFocus: false }
  )
  const { data: list } = useSWR<{ pipelines: Pipeline[] }>("/api/pipelines")
  const jobCount = list?.pipelines.find((p) => p.id === id)?.jobCount ?? 0

  if (error)
    return (
      <Alert tone="danger" title="Pipeline tidak bisa dimuat">
        {error.message}
      </Alert>
    )
  if (!data) return <Skeleton className="h-[32rem]" />
  const p = data.pipeline

  const save = async (d: PipelineDraft) => {
    const res = await api<{ pipeline: Pipeline }>(`/api/pipelines/${id}`, {
      method: "PUT",
      body: d,
    })
    await mutate(res, { revalidate: false })
    toast({
      tone: "success",
      title: "Pipeline disimpan",
      description: `Versi ${res.pipeline.version}`,
    })
  }

  return (
    <>
      <PageHeader
        back={{ href: "/pipelines", label: "Pipeline" }}
        title={p.name}
        description={
          canEdit
            ? "Ubah pemetaan, cek rencana, lalu simpan sebagai versi baru."
            : "Hanya lihat: peran Anda tidak bisa mengubah pipeline."
        }
      />
      <PipelineEditor
        key={p.id}
        initial={{
          name: p.name,
          description: p.description,
          sourceConnectionId: p.sourceConnectionId,
          targetConnectionId: p.targetConnectionId,
          definition: p.definition,
        }}
        pipelineId={p.id}
        version={p.version}
        jobCount={jobCount}
        onSave={save}
      />
    </>
  )
}
