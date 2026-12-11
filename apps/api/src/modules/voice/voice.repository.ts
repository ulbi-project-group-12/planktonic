import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';

@Injectable()
export class VoiceRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findWorkspaceIdBySlug(slug: string): Promise<string | null> {
    const workspace = await this.prisma.workspace.findUnique({
      where: { slug },
      select: { id: true },
    });
    return workspace?.id ?? null;
  }
}
