import { createFileRoute } from '@tanstack/react-router'
import { OrbitPage } from '../pages/orbit/OrbitPage'

export const Route = createFileRoute('/orbit')({ component: OrbitPage })
