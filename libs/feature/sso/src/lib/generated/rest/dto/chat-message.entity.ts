import { Prisma } from '../../prisma-client';
import { ApiProperty } from '@nestjs/swagger';
import { ChatSession } from './chat-session.entity';

export class ChatMessage {
  @ApiProperty({
    type: 'string',
  })
  id!: string;
  @ApiProperty({
    type: 'string',
  })
  sessionId!: string;
  @ApiProperty({
    type: 'string',
  })
  role!: string;
  @ApiProperty({
    type: 'string',
  })
  content!: string;
  @ApiProperty({
    type: () => Object,
    nullable: true,
  })
  sources!: Prisma.JsonValue | null;
  @ApiProperty({
    type: () => Object,
    nullable: true,
  })
  steps!: Prisma.JsonValue | null;
  @ApiProperty({
    type: 'string',
  })
  status!: string;
  @ApiProperty({
    type: 'string',
    nullable: true,
  })
  error!: string | null;
  @ApiProperty({
    type: 'string',
    nullable: true,
  })
  llmModel!: string | null;
  @ApiProperty({
    type: 'integer',
    format: 'int32',
    nullable: true,
  })
  promptTokens!: number | null;
  @ApiProperty({
    type: 'integer',
    format: 'int32',
    nullable: true,
  })
  completionTokens!: number | null;
  @ApiProperty({
    type: 'string',
    format: 'Decimal.js',
    nullable: true,
  })
  costUsd!: Prisma.Decimal | null;
  @ApiProperty({
    type: 'string',
    format: 'date-time',
  })
  createdAt!: Date;
  @ApiProperty({
    type: () => ChatSession,
    required: false,
  })
  session?: ChatSession;
}
