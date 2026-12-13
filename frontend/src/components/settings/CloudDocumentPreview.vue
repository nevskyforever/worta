<script setup lang="ts">
import { watch } from 'vue'
import type { PortableDocument } from '@/cloud/documentCodec'
import { cloudDocumentForReading } from '@/platform/web/cloudWorkspaceReader'
import { EditorContent, useEditor } from '@tiptap/vue-3'
import { createDocumentEditorExtensions } from '@/components/documents/editor/editorExtensions'

const props = defineProps<{ document: PortableDocument }>()
const preview = useEditor({
  extensions: createDocumentEditorExtensions(true, true),
  editable: false,
  content: cloudDocumentForReading(props.document),
})
watch(() => props.document, doc => preview.value?.commands.setContent(cloudDocumentForReading(doc)))
</script>

<template>
  <EditorContent :editor="preview" />
</template>
